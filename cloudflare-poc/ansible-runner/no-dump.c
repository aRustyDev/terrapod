#include <sys/prctl.h>
#include <unistd.h>

// Kubernetes runs both the lease holder and Ansible as UID 1000. Prevent
// Ansible from inspecting the lease holder through procfs or ptrace.
__attribute__((constructor)) static void protect_lease_holder(void) {
    if (prctl(PR_SET_DUMPABLE, 0L, 0L, 0L, 0L) == -1) {
        static const char message[] = "Configure runner process isolation failed\n";
        (void)write(STDERR_FILENO, message, sizeof(message) - 1);
        _exit(1);
    }
}
