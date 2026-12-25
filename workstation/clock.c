// Linux 64 bit. libc にリンクせず、呼び出した側の libc を使う。
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <errno.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static const int64_t *millis;

__attribute__((constructor)) static void start(void) {
    int fd = open("/run/world-clock/ms", O_RDONLY);
    if (fd < 0) return;
    void *p = mmap(NULL, sizeof(int64_t), PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (p != MAP_FAILED) millis = p;
}

// 別のコマンドだけで時刻が合っても、本体が静的リンクなら合わない。
static void report(int64_t ms) {
    static int reported;
    if (__atomic_load_n(&reported, __ATOMIC_RELAXED) ||
        __atomic_exchange_n(&reported, 1, __ATOMIC_RELAXED)) return;
    int saved = errno;
    char path[64], value[64], comm[17] = {0};
    int proc = open("/proc/self/comm", O_RDONLY);
    if (proc >= 0) {
        read(proc, comm, sizeof comm - 1);
        close(proc);
    }
    snprintf(path, sizeof path, "/dev/shm/.world-clock-%u-%d", getuid(), getpid());
    // exec 後も PID は同じ。起動スクリプトの記録を本体のものに替える。
    unlink(path);
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0644);
    if (fd >= 0) {
        int size = snprintf(value, sizeof value, "%lld %s", (long long)ms, comm);
        write(fd, value, size);
        close(fd);
    }
    errno = saved;
}

// 待ち時間に使う単調時計には触らない。
int clock_gettime(clockid_t id, struct timespec *ts) {
    if (!millis || (id != CLOCK_REALTIME && id != CLOCK_REALTIME_COARSE))
        return syscall(SYS_clock_gettime, id, ts);
    int64_t ms = __atomic_load_n(millis, __ATOMIC_RELAXED);
    report(ms);
    ts->tv_sec = ms / 1000;
    ts->tv_nsec = (ms % 1000) * 1000000;
    if (ts->tv_nsec < 0) {
        ts->tv_sec--;
        ts->tv_nsec += 1000000000;
    }
    return 0;
}

int gettimeofday(struct timeval *tv, void *zone) {
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts)) return -1;
    tv->tv_sec = ts.tv_sec;
    tv->tv_usec = ts.tv_nsec / 1000;
    return 0;
}

time_t time(time_t *out) {
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts)) return -1;
    if (out) *out = ts.tv_sec;
    return ts.tv_sec;
}
