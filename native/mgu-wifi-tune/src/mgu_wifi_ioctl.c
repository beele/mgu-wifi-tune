/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * mgu_wifi_ioctl.c - tiny, zero-libc, static Linux x86_64 helper for NXP moal
 * private IOCTLs (SIOCDEVPRIVATE+1 = 0x89F1, woal_android_priv_cmd) and
 * passive NETLINK_ROUTE (RTMGRP_LINK) interface watching.
 *
 * Usage:
 *   mgu-wifi-ioctl get <iface> <subcmd>       Read binary u32 MRVL_CMD result
 *   mgu-wifi-ioctl set <iface> <cmd_string>   Send ASCII MRVL_CMD string
 *   mgu-wifi-ioctl watch                      Stream RTM_NEWLINK/DELLINK lines
 */
#include <stdint.h>

static inline long sc1(long n, long a1) {
    long r;
    __asm__ volatile("syscall" : "=a"(r) : "a"(n), "D"(a1) : "rcx", "r11", "memory");
    return r;
}

static inline long sc3(long n, long a1, long a2, long a3) {
    long r;
    __asm__ volatile("syscall" : "=a"(r) : "a"(n), "D"(a1), "S"(a2), "d"(a3) : "rcx", "r11", "memory");
    return r;
}

#define SYS_read    0
#define SYS_write   1
#define SYS_close   3
#define SYS_ioctl   16
#define SYS_socket  41
#define SYS_bind    49
#define SYS_exit    60

#define AF_INET          2
#define AF_NETLINK       16
#define SOCK_DGRAM       2
#define SOCK_RAW         3
#define NETLINK_ROUTE    0
#define RTMGRP_LINK      1
#define RTM_NEWLINK      16
#define RTM_DELLINK      17
#define IFLA_IFNAME      3
#define EINTR_NEG        (-4)
#define MOAL_ANDROID_CMD 0x89F1

struct android_wifi_priv_cmd {
    char *buf;
    int32_t used_len;
    int32_t total_len;
};

struct iwreq_buf {
    char ifr_name[16];
    struct {
        void *pointer;
        uint16_t length;
        uint16_t flags;
    } data;
    char pad[48];
};

struct sockaddr_nl {
    uint16_t nl_family;
    uint16_t nl_pad;
    uint32_t nl_pid;
    uint32_t nl_groups;
};

struct nlmsghdr {
    uint32_t nlmsg_len;
    uint16_t nlmsg_type;
    uint16_t nlmsg_flags;
    uint32_t nlmsg_seq;
    uint32_t nlmsg_pid;
};

struct ifinfomsg {
    uint8_t ifi_family;
    uint8_t __ifi_pad;
    uint16_t ifi_type;
    int32_t ifi_index;
    uint32_t ifi_flags;
    uint32_t ifi_change;
};

struct rtattr {
    uint16_t rta_len;
    uint16_t rta_type;
};

static void out_buf(const char *s, long n) {
    if (n > 0) {
        sc3(SYS_write, 1, (long)s, n);
    }
}

static void out_str(const char *s) {
    long n = 0;
    while (s[n]) n++;
    out_buf(s, n);
}

static void out_char(char c) {
    sc3(SYS_write, 1, (long)&c, 1);
}

static void out_hex(uint32_t v) {
    char buf[10];
    buf[0] = '0';
    buf[1] = 'x';
    for (int i = 0; i < 8; i++) {
        int d = (int)((v >> (28 - i * 4)) & 0xf);
        buf[2 + i] = (char)(d < 10 ? ('0' + d) : ('a' + d - 10));
    }
    out_buf(buf, 10);
}

static void out_dec(int32_t v) {
    char buf[16];
    int p = 15;
    int neg = 0;
    uint32_t u;
    if (v < 0) {
        neg = 1;
        u = (uint32_t)(-(int64_t)v);
    } else {
        u = (uint32_t)v;
    }
    if (u == 0) {
        buf[p--] = '0';
    }
    while (u > 0) {
        buf[p--] = (char)('0' + (u % 10));
        u /= 10;
    }
    if (neg) {
        buf[p--] = '-';
    }
    out_buf(buf + p + 1, 15 - p);
}

static void zero_mem(void *p, int n) {
    char *c = (char *)p;
    for (int i = 0; i < n; i++) c[i] = 0;
}

static void copy_name(char *dst, const char *src) {
    for (int i = 0; i < 15 && src[i]; i++) dst[i] = src[i];
}

static int streq(const char *a, const char *b) {
    while (*a && *b && *a == *b) {
        a++;
        b++;
    }
    return *a == 0 && *b == 0;
}

static int do_watch(void) {
    long fd = sc3(SYS_socket, AF_NETLINK, SOCK_RAW, NETLINK_ROUTE);
    if (fd < 0) {
        out_dec((int32_t)fd);
        out_char('\n');
        return 3;
    }
    struct sockaddr_nl sa;
    zero_mem(&sa, sizeof(sa));
    sa.nl_family = AF_NETLINK;
    sa.nl_groups = RTMGRP_LINK;
    long br = sc3(SYS_bind, fd, (long)&sa, sizeof(sa));
    if (br < 0) {
        out_dec((int32_t)br);
        out_char('\n');
        sc1(SYS_close, fd);
        return 4;
    }

    char buf[4096];
    for (;;) {
        long n = sc3(SYS_read, fd, (long)buf, sizeof(buf));
        if (n == EINTR_NEG) {
            continue;
        }
        if (n <= 0) {
            break;
        }
        long off = 0;
        while (off + (long)sizeof(struct nlmsghdr) <= n) {
            struct nlmsghdr *nh = (struct nlmsghdr *)(buf + off);
            if (nh->nlmsg_len < sizeof(struct nlmsghdr) || off + (long)nh->nlmsg_len > n) {
                break;
            }
            if ((nh->nlmsg_type == RTM_NEWLINK || nh->nlmsg_type == RTM_DELLINK) &&
                nh->nlmsg_len >= sizeof(struct nlmsghdr) + sizeof(struct ifinfomsg)) {
                struct ifinfomsg *ifi = (struct ifinfomsg *)(buf + off + sizeof(struct nlmsghdr));
                long rta_off = off + (long)sizeof(struct nlmsghdr) + (long)sizeof(struct ifinfomsg);
                long msg_end = off + (long)nh->nlmsg_len;
                const char *ifname = 0;
                long ifname_len = 0;
                while (rta_off + (long)sizeof(struct rtattr) <= msg_end) {
                    struct rtattr *rta = (struct rtattr *)(buf + rta_off);
                    if (rta->rta_len < sizeof(struct rtattr) || rta_off + (long)rta->rta_len > msg_end) {
                        break;
                    }
                    if (rta->rta_type == IFLA_IFNAME) {
                        ifname = buf + rta_off + sizeof(struct rtattr);
                        long max_len = (long)rta->rta_len - (long)sizeof(struct rtattr);
                        ifname_len = 0;
                        while (ifname_len < max_len && ifname[ifname_len]) {
                            ifname_len++;
                        }
                        break;
                    }
                    long aligned = ((long)rta->rta_len + 3L) & ~3L;
                    if (aligned <= 0) break;
                    rta_off += aligned;
                }
                if (ifname && ifname_len > 0) {
                    out_str(nh->nlmsg_type == RTM_NEWLINK ? "new " : "del ");
                    out_dec(ifi->ifi_index);
                    out_char(' ');
                    out_hex(ifi->ifi_flags);
                    out_char(' ');
                    out_buf(ifname, ifname_len);
                    out_char('\n');
                }
            }
            long step = ((long)nh->nlmsg_len + 3L) & ~3L;
            if (step <= 0) break;
            off += step;
        }
    }
    sc1(SYS_close, fd);
    return 0;
}

void entry_main(long *sp) {
    int argc = (int)sp[0];
    char **argv = (char **)(sp + 1);
    if (argc < 2) {
        sc1(SYS_exit, 2);
    }

    const char *mode = argv[1];
    if (streq(mode, "watch")) {
        sc1(SYS_exit, do_watch());
    }

    if (argc < 4) {
        sc1(SYS_exit, 2);
    }

    const char *iface = argv[2];
    const char *cmd = argv[3];

    long fd = sc3(SYS_socket, AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) {
        out_dec((int32_t)fd);
        out_char('\n');
        sc1(SYS_exit, 3);
    }

    struct iwreq_buf req;
    zero_mem(&req, sizeof(req));
    copy_name(req.ifr_name, iface);

    struct android_wifi_priv_cmd priv_cmd;
    char buf[2048];
    zero_mem(buf, sizeof(buf));

    if (streq(mode, "set")) {
        int len = 0;
        while (cmd[len] && len < 2000) {
            buf[len] = cmd[len];
            len++;
        }
        buf[len] = 0;
        priv_cmd.buf = buf;
        priv_cmd.used_len = len + 1;
        priv_cmd.total_len = (int32_t)sizeof(buf);
        req.data.pointer = &priv_cmd;
        long r = sc3(SYS_ioctl, fd, MOAL_ANDROID_CMD, (long)&req);
        sc1(SYS_close, fd);
        out_dec((int32_t)r);
        out_char(':');
        out_dec(priv_cmd.used_len);
        out_char('\n');
        if (r >= 0) {
            int n = 0;
            while (n < 2000 && buf[n]) n++;
            if (n > 0) {
                out_buf(buf, n);
                out_char('\n');
            }
        }
        sc1(SYS_exit, r < 0 ? 8 : 0);
    }

    if (streq(mode, "get")) {
        const char *pfx = "MRVL_CMD";
        int len = 0;
        for (int i = 0; pfx[i]; i++) buf[len++] = pfx[i];
        for (int i = 0; cmd[i] && len < 100; i++) buf[len++] = cmd[i];
        buf[len++] = 0;
        priv_cmd.buf = buf;
        priv_cmd.used_len = len;
        priv_cmd.total_len = (int32_t)sizeof(buf);
        req.data.pointer = &priv_cmd;
        long r = sc3(SYS_ioctl, fd, MOAL_ANDROID_CMD, (long)&req);
        sc1(SYS_close, fd);
        out_dec((int32_t)r);
        out_char(':');
        out_dec(priv_cmd.used_len);
        if (r >= 0 && priv_cmd.used_len > 0) {
            int cnt = priv_cmd.used_len / 4;
            if (cnt > 32) cnt = 32;
            uint32_t *u = (uint32_t *)buf;
            for (int i = 0; i < cnt; i++) {
                out_char(' ');
                out_dec((int32_t)u[i]);
            }
        }
        out_char('\n');
        sc1(SYS_exit, r < 0 ? 9 : 0);
    }

    sc1(SYS_close, fd);
    sc1(SYS_exit, 2);
}

__asm__(
    ".section .text.start,\"ax\",@progbits\n"
    ".globl _start\n"
    "_start:\n"
    "  mov %rsp, %rdi\n"
    "  and $-16, %rsp\n"
    "  call entry_main\n"
);
