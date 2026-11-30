// Trusted Pi Chat helper, built explicitly with npm run build:git-reader.
// stdout is raw bytes on success only; 2 = unavailable, 3 = too large.
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/param.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAX_BYTES (256 * 1024)
#define BASE_FLAGS (O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY)
#define DIR_FLAGS (BASE_FLAGS | O_DIRECTORY)
#define TARGET_FLAGS (BASE_FLAGS | O_NOFOLLOW_ANY | O_RESOLVE_BENEATH)

static int same_object(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

// Older kernels may ignore a flag even when the SDK defines it. Probe each
// restriction on known macOS system paths, opening directories but reading
// nothing. An unusual system layout or failed probe disables the reader.
static int containment_supported(void) {
    int usr = open("/usr", DIR_FLAGS | O_NOFOLLOW);
    if (usr < 0) return 0;
    int parent = openat(usr, "..", DIR_FLAGS);
    int escape = parent < 0 ? -1 : openat(usr, "..", DIR_FLAGS | O_RESOLVE_BENEATH);
    struct stat a, b;
    int beneath = parent >= 0 && escape < 0 && fstat(usr, &a) == 0 &&
        fstat(parent, &b) == 0 && !same_object(&a, &b);
    if (escape >= 0) close(escape);
    if (parent >= 0) close(parent);
    close(usr);
    if (!beneath || lstat("/var", &a) != 0 || !S_ISLNK(a.st_mode)) return 0;
    int normal = open("/var/.", DIR_FLAGS);
    if (normal < 0) return 0;
    close(normal);
    int link = open("/var/.", DIR_FLAGS | O_NOFOLLOW_ANY);
    if (link >= 0) { close(link); return 0; }
    return 1;
}

static int valid_relative(const char *path) {
    for (;;) {
        size_t count = strcspn(path, "/");
        if (count == 0 || (count == 1 && path[0] == '.') ||
            (count == 2 && path[0] == '.' && path[1] == '.')) return 0;
        if (path[count] == '\0') return 1;
        path += count + 1;
    }
}

static int parse_id(const char *input, uintmax_t *value) {
    if (input[0] == '\0' || input[strspn(input, "0123456789")] != '\0') return 0;
    errno = 0;
    *value = strtoumax(input, NULL, 10);
    return errno == 0;
}

static int descriptor_at(int fd, const char *expected, const struct stat *info) {
    char path[MAXPATHLEN] = {0};
    struct stat named;
    // Do not trust a cached pathname on its own: require that the name still
    // names this inode. This extra lookup does not open a file or read bytes.
    return fcntl(fd, F_GETPATH, path) == 0 && memchr(path, '\0', sizeof(path)) &&
        strcmp(path, expected) == 0 && lstat(expected, &named) == 0 &&
        same_object(info, &named);
}

int main(int argc, char **argv) {
    uintmax_t dev, ino;
    char target[MAXPATHLEN];
    if (argc != 5 || argv[1][0] != '/' || !valid_relative(argv[2]) ||
        !parse_id(argv[3], &dev) || !parse_id(argv[4], &ino)) return 2;
    int target_length = snprintf(target, sizeof(target), "%s/%s", argv[1], argv[2]);
    if (target_length < 0 || (size_t)target_length >= sizeof(target) || !containment_supported()) return 2;

    int root = open(argv[1], DIR_FLAGS | O_NOFOLLOW_ANY);
    struct stat root_info, before, after;
    if (root < 0 || fstat(root, &root_info) != 0 ||
        (uintmax_t)root_info.st_dev != dev || (uintmax_t)root_info.st_ino != ino ||
        !descriptor_at(root, argv[1], &root_info)) return 2;

    // Resolve the *entire* relative path inside the opened root in one kernel
    // operation. A sequence of openat calls on individual parent directories
    // could continue traversing a directory after it was moved outside root.
    int fd = openat(root, argv[2], TARGET_FLAGS);
    if (fd < 0 || fstat(fd, &before) != 0 || !S_ISREG(before.st_mode) ||
        before.st_dev != root_info.st_dev || before.st_nlink != 1 ||
        !descriptor_at(fd, target, &before) || !descriptor_at(root, argv[1], &root_info)) return 2;
    if (before.st_size < 0 || before.st_size > MAX_BYTES) return 3;

    static unsigned char data[MAX_BYTES + 1];
    size_t used = 0;
    while (used < sizeof(data)) {
        ssize_t count = read(fd, data + used, sizeof(data) - used);
        if (count < 0 && errno == EINTR) continue;
        if (count < 0) return 2;
        if (count == 0) break;
        used += (size_t)count;
    }
    if (used > MAX_BYTES) return 3;
    // Renames do not redirect reads on fd. Recheck before publishing, so a
    // detected move or concurrent edit during the read emits no file bytes.
    if (fstat(fd, &after) != 0 || after.st_nlink != 1 || after.st_size != (off_t)used ||
        before.st_mtimespec.tv_sec != after.st_mtimespec.tv_sec ||
        before.st_mtimespec.tv_nsec != after.st_mtimespec.tv_nsec ||
        before.st_ctimespec.tv_sec != after.st_ctimespec.tv_sec ||
        before.st_ctimespec.tv_nsec != after.st_ctimespec.tv_nsec ||
        !descriptor_at(fd, target, &after) || !descriptor_at(root, argv[1], &root_info)) return 2;
    close(fd);
    close(root);
    return fwrite(data, 1, used, stdout) == used && fflush(stdout) == 0 ? 0 : 2;
}
