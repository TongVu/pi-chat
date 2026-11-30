// Test-only interposition, never linked into the installed reader. Move a
// parent (or the whole root) at exactly the boundary of the real rooted open.
#define _DARWIN_C_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void swap_directory(void) {
    const char *from = getenv("PI_TEST_FROM");
    const char *to = getenv("PI_TEST_MOVED");
    const char *redirect = getenv("PI_TEST_REDIRECT");
    if (!from || !to || !redirect || rename(from, to) != 0 || symlink(redirect, from) != 0) _exit(90);
}

static int intercepted_openat(int dir, const char *path, int flags) {
    if (strcmp(path, "nested/target.txt") != 0) return openat(dir, path, flags);
    const char *when = getenv("PI_TEST_WHEN");
    if (!when) _exit(90);
    if (strcmp(when, "before") == 0) swap_directory();
    int fd = openat(dir, path, flags);
    if (strcmp(when, "after") == 0 && fd >= 0) swap_directory();
    return fd;
}

static ssize_t forbidden_read(int fd, void *buffer, size_t length) {
    (void)fd; (void)buffer; (void)length;
    _exit(91); // A blocked read must not even try to consume file bytes.
}

#define openat intercepted_openat
#define read forbidden_read
#include "../../src/native/dashboard-git-read-darwin.c"
