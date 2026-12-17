#include <stdio.h>
#include <unistd.h>

extern char **environ;

int main(void) {
    /* package.json's start flags exactly; the profile's NODE_EXTRA_CA_CERTS gives node a CA store. */
    char *args[] = { NODE_BINARY, "--experimental-sqlite", "--experimental-eventsource", APP_ENTRY, NULL };
    execve(NODE_BINARY, args, environ);
    perror("lnurl-enclave: execve");
    return 1;
}
