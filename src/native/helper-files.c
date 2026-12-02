#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#if defined(__linux__)
#include <sys/syscall.h>
#include <linux/openat2.h>
#endif
#if defined(__APPLE__)
#include <sys/param.h>
#endif

#define MAX_FILE (96 * 1024)
#define MAX_RESULTS 40
#define MAX_VISITS 3000
#define MAX_PATH_BYTES 4096

static int rootfd = -1;
static int visits = 0;
static int results = 0;
static int failed = 0;
static int denied = 0;
static int io_failed = 0;
static int fatal = 0;
static int limited = 0;
static char rootpath[MAX_PATH_BYTES];
static char result_paths[MAX_RESULTS][MAX_PATH_BYTES];
static struct stat root_info;

static int denied_errno(int error) {
  return error == ENOENT || error == ENOTDIR || error == ELOOP || error == EACCES || error == EPERM || error == EXDEV;
}
static int valid_path(const char *path) {
  if (!path || !*path || path[0] == '/' || strlen(path) >= MAX_PATH_BYTES || strchr(path, '\\')) return 0;
  const char *p = path;
  while (*p) {
    const char *end = strchr(p, '/');
    size_t n = end ? (size_t)(end - p) : strlen(p);
    if (!n || (n == 1 && p[0] == '.') || (n == 2 && p[0] == '.' && p[1] == '.')) return 0;
    if (!end) break;
    p = end + 1;
  }
  return 1;
}
static int contains_ci(const char *part, size_t n, const char *needle) {
  size_t m = strlen(needle);
  if (m > n) return 0;
  for (size_t i = 0; i + m <= n; i++) {
    size_t j = 0;
    for (; j < m; j++) {
      char a = part[i + j], b = needle[j];
      if (a >= 'A' && a <= 'Z') a = (char)(a - 'A' + 'a');
      if (a != b) break;
    }
    if (j == m) return 1;
  }
  return 0;
}
static int private_component(const char *part, size_t n) {
  static const char *names[] = { ".git", ".ssh", ".gnupg", ".aws", ".azure", ".config", ".npm", ".pki", ".pi" };
  for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) if (strlen(names[i]) == n && contains_ci(part, n, names[i])) return 1;
  if ((n >= 4 && contains_ci(part, 4, ".env")) || (n >= 4 && contains_ci(part + n - 4, 4, ".pem")) ||
      (n >= 4 && contains_ci(part + n - 4, 4, ".key")) || (n >= 4 && contains_ci(part + n - 4, 4, ".p12")) ||
      (n == 6 && contains_ci(part, n, "id_rsa")) || (n == 10 && contains_ci(part, n, "id_ed25519"))) return 1;
  if (contains_ci(part, n, "secret") || contains_ci(part, n, "credential")) return 1;
  if ((n == 6 && contains_ci(part, n, ".netrc")) || (n == 6 && contains_ci(part, n, ".npmrc")) || (n == 7 && contains_ci(part, n, ".pypirc"))) return 1;
  return 0;
}
static int excluded(const char *path) {
  const char *p = path;
  while (*p) {
    const char *end = strchr(p, '/');
    size_t n = end ? (size_t)(end - p) : strlen(p);
    if (private_component(p, n)) return 1;
    if (!end) break;
    p = end + 1;
  }
  return 0;
}
static int rooted_open(const char *path, int flags) {
#if defined(__linux__)
  struct open_how how = { .flags = (uint64_t)(flags | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK),
    .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV };
  return (int)syscall(SYS_openat2, rootfd, path, &how, sizeof(how));
#elif defined(__APPLE__)
  return openat(rootfd, path, flags | O_CLOEXEC | O_NOFOLLOW_ANY | O_RESOLVE_BENEATH | O_NONBLOCK);
#else
  (void)path; (void)flags; errno = ENOTSUP; return -1;
#endif
}
#if defined(__APPLE__)
static int containment_supported(void) {
  int usr = open("/usr", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
  if (usr < 0) return 0;
  int parent = openat(usr, "..", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  int escape = parent < 0 ? -1 : openat(usr, "..", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_RESOLVE_BENEATH);
  struct stat a, b;
  int beneath = parent >= 0 && escape < 0 && fstat(usr, &a) == 0 && fstat(parent, &b) == 0 && (a.st_dev != b.st_dev || a.st_ino != b.st_ino);
  if (escape >= 0) close(escape);
  if (parent >= 0) close(parent);
  close(usr);
  if (!beneath || lstat("/var", &a) != 0 || !S_ISLNK(a.st_mode)) return 0;
  int normal = open("/var/.", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (normal < 0) return 0;
  close(normal);
  int link = open("/var/.", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW_ANY);
  if (link >= 0) { close(link); return 0; }
  return 1;
}
static int descriptor_matches(int fd, const char *expected, const struct stat *info) {
  char path[MAXPATHLEN] = {0}, target[MAXPATHLEN] = {0};
  struct stat named;
  int n = strcmp(expected, ".") == 0 ? snprintf(target, sizeof(target), "%s", rootpath) : snprintf(target, sizeof(target), "%s/%s", rootpath, expected);
  return n >= 0 && (size_t)n < sizeof(target) && fcntl(fd, F_GETPATH, path) == 0 && memchr(path, '\0', sizeof(path)) && strcmp(path, target) == 0 &&
    lstat(target, &named) == 0 && named.st_dev == info->st_dev && named.st_ino == info->st_ino;
}
#else
static int containment_supported(void) { return 1; }
static int descriptor_matches(int fd, const char *expected, const struct stat *info) {
  (void)fd;
  char path[MAX_PATH_BYTES];
  struct stat named;
  int n = strcmp(expected, ".") == 0 ? snprintf(path, sizeof(path), "%s", rootpath) : snprintf(path, sizeof(path), "%s/%s", rootpath, expected);
  if (n < 0 || (size_t)n >= sizeof(path) || stat(path, &named) != 0) return 0;
  return named.st_dev == info->st_dev && named.st_ino == info->st_ino;
}
#endif
static int root_matches(void) {
  struct stat current;
  return fstat(rootfd, &current) == 0 && current.st_dev == root_info.st_dev && current.st_ino == root_info.st_ino &&
    current.st_dev == root_info.st_dev && descriptor_matches(rootfd, ".", &root_info);
}
static int dir_matches(int fd, const char *path, const struct stat *opened) {
  struct stat current;
  if (!root_matches() || fstat(fd, &current) != 0 || !S_ISDIR(current.st_mode) || current.st_dev != root_info.st_dev ||
      current.st_dev != opened->st_dev || current.st_ino != opened->st_ino) return 0;
#if defined(__linux__)
  int fresh = rooted_open(path, O_RDONLY | O_DIRECTORY);
  if (fresh < 0) return 0;
  struct stat check;
  int same = fstat(fresh, &check) == 0 && check.st_dev == current.st_dev && check.st_ino == current.st_ino;
  close(fresh);
  return same;
#else
  return descriptor_matches(fd, path, &current);
#endif
}
static void walk(const char *directory, int depth) {
  if (failed || fatal || io_failed) return;
  if (results >= MAX_RESULTS || visits >= MAX_VISITS || depth >= 48) { limited = 1; return; }
  int fd = strcmp(directory, ".") == 0 ? dup(rootfd) : rooted_open(directory, O_RDONLY | O_DIRECTORY);
  if (fd < 0) {
    int error = errno;
    if (depth == 0) { failed = 1; denied = denied_errno(error); io_failed = !denied; }
    else if (denied_errno(error)) limited = 1;
    else io_failed = 1;
    return;
  }
  struct stat opened;
  if (fstat(fd, &opened) != 0) { close(fd); io_failed = 1; return; }
  if (!S_ISDIR(opened.st_mode) || opened.st_dev != root_info.st_dev) { close(fd); if (depth == 0) { failed = 1; denied = 1; } else limited = 1; return; }
  DIR *dir = fdopendir(fd);
  if (!dir) { close(fd); io_failed = 1; return; }
  struct dirent *entry;
  for (;;) {
    errno = 0;
    entry = readdir(dir);
    if (!entry) { if (errno != 0) io_failed = 1; break; }
    if (results >= MAX_RESULTS || visits >= MAX_VISITS) { limited = 1; break; }
    if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
    visits++;
    char path[MAX_PATH_BYTES];
    int n = strcmp(directory, ".") == 0 ? snprintf(path, sizeof(path), "%s", entry->d_name) : snprintf(path, sizeof(path), "%s/%s", directory, entry->d_name);
    if (n < 0) { io_failed = 1; break; }
    if ((size_t)n >= sizeof(path)) { limited = 1; continue; }
    if (excluded(path)) continue;
    struct stat info;
    if (fstatat(dirfd(dir), entry->d_name, &info, AT_SYMLINK_NOFOLLOW) != 0) {
      int error = errno;
      if (denied_errno(error)) { limited = 1; continue; }
      io_failed = 1; break;
    }
    if (S_ISLNK(info.st_mode) || info.st_dev != root_info.st_dev) continue;
    if (S_ISDIR(info.st_mode)) {
      if (depth + 1 >= 48) limited = 1;
      else walk(path, depth + 1);
    }
    else if (S_ISREG(info.st_mode) && info.st_nlink == 1 && results < MAX_RESULTS) {
      memcpy(result_paths[results], path, (size_t)n + 1);
      results++;
    }
    if (failed || io_failed || fatal) break;
  }
  if (!dir_matches(dirfd(dir), directory, &opened)) fatal = 1;
  if (results >= MAX_RESULTS || visits >= MAX_VISITS) limited = 1;
  closedir(dir);
}
static int parse_id(const char *text, uintmax_t *out) {
  if (!*text || text[strspn(text, "0123456789")] != '\0') return 0;
  errno = 0; *out = strtoumax(text, NULL, 10); return errno == 0;
}
int main(int argc, char **argv) {
  uintmax_t dev, ino;
  if (argc != 7 || argv[1][0] != '/' || strcmp(argv[4], "pi-chat-helper-v1") != 0 || !parse_id(argv[2], &dev) || !parse_id(argv[3], &ino)) return 2;
  if (!containment_supported()) return 4;
  int n = snprintf(rootpath, sizeof(rootpath), "%s", argv[1]);
  if (n < 0 || (size_t)n >= sizeof(rootpath)) return 6;
  rootfd = open(rootpath, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
  if (rootfd < 0) return 5;
  if (fstat(rootfd, &root_info) != 0) return 6;
  if ((uintmax_t)root_info.st_dev != dev || (uintmax_t)root_info.st_ino != ino) return 5;
  if (!root_matches()) return 5;
#if defined(__linux__)
  int probe = rooted_open(".", O_RDONLY | O_DIRECTORY);
  if (probe < 0 && (errno == ENOSYS || errno == EINVAL)) return 4;
  if (probe >= 0) close(probe);
#endif
  if (strcmp(argv[5], "list") == 0) {
    const char *path = argv[6];
    if (strcmp(path, ".") != 0 && (!valid_path(path) || excluded(path))) return 7;
    walk(path, 0);
    if (failed) return denied ? 7 : 6;
    if (fatal || !root_matches()) return 5;
    if (io_failed) return 6;
    const unsigned char header[] = { 'P', 'I', 'F', 'L', 1, (unsigned char)(limited ? 'L' : 'C') };
    if (fwrite(header, 1, sizeof(header), stdout) != sizeof(header)) return 6;
    for (int i = 0; i < results; i++) if (fwrite(result_paths[i], 1, strlen(result_paths[i]) + 1, stdout) != strlen(result_paths[i]) + 1) return 6;
    return fflush(stdout) == 0 ? 0 : 6;
  }
  if (strcmp(argv[5], "read") != 0) return 2;
  if (!valid_path(argv[6]) || excluded(argv[6])) return 7;
  int fd = rooted_open(argv[6], O_RDONLY);
  struct stat before, after;
  if (fd < 0) return denied_errno(errno) ? 7 : 6;
  if (fstat(fd, &before) != 0) { close(fd); return 6; }
  if (!S_ISREG(before.st_mode) || before.st_dev != root_info.st_dev || before.st_nlink != 1) { close(fd); return 7; }
  if (before.st_size < 0 || before.st_size > MAX_FILE) return 3;
  unsigned char buffer[MAX_FILE + 1]; size_t used = 0;
  while (used < sizeof(buffer)) {
    ssize_t count = read(fd, buffer + used, sizeof(buffer) - used);
    if (count < 0 && errno == EINTR) continue;
    if (count < 0) { close(fd); return 6; }
    if (count == 0) break;
    used += (size_t)count;
  }
  if (used > MAX_FILE) { close(fd); return 3; }
  if (fstat(fd, &after) != 0) { close(fd); return 6; }
  if (after.st_dev != root_info.st_dev || after.st_nlink != 1 || after.st_size != (off_t)used ||
      before.st_mtime != after.st_mtime || before.st_ctime != after.st_ctime || !root_matches()) { close(fd); return 5; }
#if defined(__linux__)
  int current = rooted_open(argv[6], O_RDONLY);
  struct stat path_info;
  if (current < 0 || fstat(current, &path_info) != 0 || path_info.st_dev != after.st_dev || path_info.st_ino != after.st_ino) return 5;
  close(current);
#else
  if (!descriptor_matches(fd, argv[6], &after)) return 5;
#endif
  close(fd);
  const unsigned char header[] = { 'P', 'I', 'F', 'R', 1 };
  if (fwrite(header, 1, sizeof(header), stdout) != sizeof(header)) return 6;
  return fwrite(buffer, 1, used, stdout) == used && fflush(stdout) == 0 ? 0 : 6;
}
