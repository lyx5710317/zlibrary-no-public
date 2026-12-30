// Unprivileged macOS handoff. The parent has already verified the signed
// manifest, the DMG and both bundles. Never copy over a running application.
#include <errno.h>
#include <limits.h>
#include <poll.h>
#include <removefile.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int same_dir(const char *path, dev_t device, ino_t inode) {
    struct stat st;
    return !lstat(path, &st) && S_ISDIR(st.st_mode) && st.st_dev == device && st.st_ino == inode;
}

// A one-shot pipe is inherited only by the new main process. An early exit,
// failure to exec or missing acknowledgement must not discard the backup.
static int launch(char **args, int rollback) {
    int fd[2];
    if (pipe(fd)) return 0;
    pid_t child;
    posix_spawn_file_actions_t actions;
    int err = posix_spawn_file_actions_init(&actions);
    if (!err) {
        err = posix_spawn_file_actions_addclose(&actions, fd[0]);
        if (!err) err = posix_spawn_file_actions_adddup2(&actions, fd[1], 3);
        if (!err) err = posix_spawn_file_actions_addclose(&actions, fd[1]);
        if (!err) err = setenv("ZLIB_MAC_UPDATE", rollback ? "rollback" : "launch", 1);
        if (!err) err = posix_spawn(&child, args[0], &actions, NULL, args, environ);
        posix_spawn_file_actions_destroy(&actions);
    }
    close(fd[1]);
    if (err || rollback) {
        close(fd[0]);
        return !err;
    }

    struct pollfd ack = { .fd = fd[0], .events = POLLIN };
    char byte;
    int result;
    do { result = poll(&ack, 1, 120000); } while (result < 0 && errno == EINTR);
    int ready = result > 0 && (ack.revents & POLLIN)
        && read(fd[0], &byte, 1) == 1 && byte == 'Y';
    close(fd[0]);
    if (ready) return 1;
    // Only signal our own, unreaped child. If it cannot stop, keep both
    // bundles in place instead of swapping a running executable.
    for (int i = 0; i < 100; ++i) {
        pid_t stopped;
        do { stopped = waitpid(child, NULL, WNOHANG); } while (stopped < 0 && errno == EINTR);
        if (stopped == child) return 0;
        if (stopped < 0) return -1;
        if (i == 0) kill(child, SIGTERM);
        usleep(100000);
    }
    return -1;
}

int main(int argc, char **argv) {
    if (argc < 6) return 1;
    const char *installed = argv[1], *staged = argv[2];
    dev_t device = (dev_t)strtol(argv[3], NULL, 10);
    ino_t previous = strtoull(argv[4], NULL, 10), next = strtoull(argv[5], NULL, 10);
    pid_t parent = getppid();
    char executable[PATH_MAX], folder[PATH_MAX];
    if (parent <= 1 || installed[0] != '/' || previous == next ||
        snprintf(executable, sizeof executable, "%s/Contents/MacOS/Z-Library", installed) >= (int)sizeof executable ||
        strlcpy(folder, staged, sizeof folder) >= sizeof folder) return 1;

    char *leaf = strrchr(folder, '/');
    if (!leaf || strcmp(leaf, "/Z-Library.app")) return 1;
    *leaf = 0;
    leaf = strrchr(folder, '/');
    struct stat directory;
    if (!leaf || strncmp(leaf, "/.zlibrary-update-", strlen("/.zlibrary-update-")) ||
        strrchr(installed, '/') - installed != leaf - folder || strncmp(installed, folder, leaf - folder) ||
        lstat(folder, &directory) || !S_ISDIR(directory.st_mode) || directory.st_uid != geteuid() ||
        (directory.st_mode & 077) || !same_dir(installed, device, previous) || !same_dir(staged, device, next)) return 1;

    char command;
    if (write(1, "R", 1) != 1 || read(0, &command, 1) != 1 || command != 'I') return 1;
    // Preserve stdio numbers so the health pipe always occupies descriptors 3 and 4.
    if (!freopen("/dev/null", "r", stdin) || !freopen("/dev/null", "w", stdout)) return 1;
    for (int i = 0; getppid() == parent && i < 600; ++i) usleep(100000);
    if (getppid() == parent || !same_dir(installed, device, previous)) return 1;
    argv[5] = executable;
    char **args = argv + 5;

    // RENAME_SWAP is atomic on APFS. The original stays at a known path even
    // across a power loss. Never fall back to deleting or overwriting the app.
    ino_t discard = next;
    int success = 0;
    if (same_dir(folder, device, directory.st_ino) && same_dir(staged, device, next)
        && !renamex_np(installed, staged, RENAME_SWAP)) {
        if (!same_dir(installed, device, next) || !same_dir(staged, device, previous)) return 1;
        success = launch(args, 0);
        if (success < 0) return 1;
        if (success) discard = previous;
        else if (!same_dir(installed, device, next) || !same_dir(folder, device, directory.st_ino)
            || !same_dir(staged, device, previous)
            || renamex_np(installed, staged, RENAME_SWAP)) return 1;
    }
    if (!success && same_dir(installed, device, previous)) launch(args, 1);
    if (same_dir(installed, device, success ? next : previous)
        && same_dir(folder, device, directory.st_ino) && same_dir(staged, device, discard)) {
        removefile(staged, NULL, REMOVEFILE_RECURSIVE);
        rmdir(folder);
    }
    return success ? 0 : 1;
}
