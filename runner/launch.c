#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <unistd.h>

#if defined(__aarch64__)
#define NATIVE_ARCH AUDIT_ARCH_AARCH64
#elif defined(__arm__)
#define NATIVE_ARCH AUDIT_ARCH_ARM
#elif defined(__x86_64__)
#define NATIVE_ARCH AUDIT_ARCH_X86_64
#elif defined(__i386__)
#define NATIVE_ARCH AUDIT_ARCH_I386
#else
#error Unsupported runner architecture
#endif

#define DENY_NR(nr) \
  BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (nr), 0, 1), \
  BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)

static int limit(int resource, rlim_t value) {
  struct rlimit limit = {value, value};
  return setrlimit(resource, &limit);
}

int main(int argc, char **argv) {
  if (argc < 3 || getuid() == 0 || geteuid() == 0 || getgid() == 0 || getegid() == 0) return 125;
  gid_t groups[16];
  int count = getgroups(16, groups);
  if (count < 0) return 125;
  for (int i = 0; i < count; i++) if (groups[i] != getgid()) return 125;

  // The supervisor supplies an already verified workspace directory as fd 3.
  if (fchdir(3) || close(3) || limit(RLIMIT_CORE, 0) || limit(RLIMIT_NOFILE, 128) ||
      limit(RLIMIT_FSIZE, 16 * 1024 * 1024) || limit(RLIMIT_CPU, (argv[1][0] == 'a' || argv[1][0] == 'n') ? 120 : 15)) return 125;
  struct sock_filter filter[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#if defined(__x86_64__)
    BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
#endif
    DENY_NR(SYS_setsid),
    DENY_NR(SYS_setpgid),
    DENY_NR(SYS_unshare),
    DENY_NR(SYS_setns),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog program = {sizeof(filter) / sizeof(filter[0]), filter};
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program)) return 125;

  execv(argv[2], &argv[2]);
  perror("execv");
  return 126;
}
