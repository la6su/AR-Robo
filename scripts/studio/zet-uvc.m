// ZET exposure control for the local optical bench. No device open, seize, reset or streaming.
#import <Foundation/Foundation.h>
#include <poll.h>
#include <signal.h>
#include <unistd.h>
#import <IOKit/IOCFPlugIn.h>
#import <IOKit/usb/IOUSBLib.h>

static IOUSBDeviceInterface **usb;
static int terminal = -1;
static int camera(void) {
    io_iterator_t iter;
    if (IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOUSBHostDevice"),
                                     &iter))
        return 0;
    io_service_t s, found = 0;
    int count = 0;
    while ((s = IOIteratorNext(iter))) {
        io_name_t name;
        if (!IORegistryEntryGetName(s, name) && !strcmp(name, "ZET USB WEBCAM")) {
            count++;
            if (!found) {
                found = s;
                continue;
            }
        }
        IOObjectRelease(s);
    }
    IOObjectRelease(iter);
    if (count != 1)
        return 0;
    IOCFPlugInInterface **plugin = NULL;
    SInt32 score;
    IOReturn err = IOCreatePlugInInterfaceForService(found, kIOUSBDeviceUserClientTypeID,
                                                     kIOCFPlugInInterfaceID, &plugin, &score);
    IOObjectRelease(found);
    if (err || !plugin) {
        fprintf(stderr, "USB service unavailable %x\n", err);
        return 0;
    }
    (*plugin)->QueryInterface(plugin, CFUUIDGetUUIDBytes(kIOUSBDeviceInterfaceID), (void **)&usb);
    (*plugin)->Release(plugin);
    UInt16 vid, pid;
    if (!usb || (*usb)->GetDeviceVendor(usb, &vid) || (*usb)->GetDeviceProduct(usb, &pid) ||
        vid != 7119 || pid != 8835)
        return 0;
    IOUSBConfigurationDescriptorPtr cfg;
    if ((*usb)->GetConfigurationDescriptorPtr(usb, 0, &cfg) || !cfg)
        return 0;
    int control = -1;
    const unsigned char *p = (void *)cfg, *end = p + USBToHostWord(cfg->wTotalLength);
    while (end - p >= 2 && p[0] >= 2 && p[0] <= end - p) {
        if (p[1] == 4 && p[0] >= 9)
            control = p[5] == 14 && p[6] == 1 ? p[2] : -1;
        if (control >= 0 && p[1] == 0x24 && p[0] >= 16 && p[2] == 2 && p[4] == 1 && p[5] == 2) {
            fprintf(stderr, "ZET terminal %d controls %02x\n", p[3], p[15]);
            if ((p[15] & 0x0a) != 0x0a)
                return 0;
            terminal = (p[3] << 8) | control;
            return 1;
        }
        p += p[0];
    }
    return 0;
}
static int readValue(int selector, int request) {
    UInt32 value = 0;
    IOUSBDevRequest req = {.bmRequestType = 0xa1,
                           .bRequest = request,
                           .wValue = selector << 8,
                           .wIndex = terminal,
                           .wLength = (selector == 4 && request != 0x86) ? 4 : 1,
                           .pData = &value};
    IOReturn err = (*usb)->DeviceRequest(usb, &req);
    if (err || req.wLenDone != req.wLength) {
        fprintf(stderr, "UVC request %x selector %d error %x length %d\n", request, selector, err,
                (int)req.wLenDone);
        return -1;
    }
    return value;
}
// The only supported starting mode is the ZET's auto exposure (8). Change
// only its mode and absolute exposure (100 us per unit), never gain or focus.
enum { MODE = 2, UVC_EXPOSURE = 4, CURRENT = 0x81, AUTO = 8, MANUAL = 1 };
static int changed, original;
static volatile sig_atomic_t stopping;
static void finish(int sig) { stopping = 1; }

static int setValue(int selector, UInt32 value) {
    IOUSBDevRequest req = {.bmRequestType = 0x21,
                           .bRequest = 1,
                           .wValue = selector << 8,
                           .wIndex = terminal,
                           .wLength = (selector == UVC_EXPOSURE ? 4 : 1),
                           .pData = &value};
    IOReturn err = (*usb)->DeviceRequest(usb, &req);
    if (err)
        fprintf(stderr, "Cannot set UVC selector %d (%x)\n", selector, err);
    return !err;
}

static int restore(void) {
    if (!changed)
        return 1;
    // On this model GET_CUR in automatic mode reports the previously
    // programmed manual value. Restore that register as well as AE mode.
    int saved = 0;
    for (int i = 0; i < 3 && !saved; i++) {
        if (readValue(MODE, CURRENT) != MANUAL)
            break;
        if (!setValue(UVC_EXPOSURE, original))
            continue;
        usleep(65000);
        saved = readValue(UVC_EXPOSURE, CURRENT) == original;
    }
    for (int i = 0; i < 3; i++) {
        setValue(MODE, AUTO);
        usleep(65000);
        if (readValue(MODE, CURRENT) == AUTO) {
            changed = 0;
            return saved;
        }
    }
    fprintf(stderr, "Failed to restore automatic exposure\n");
    return 0;
}

static int status(void) {
    int mode = readValue(MODE, CURRENT), t = readValue(UVC_EXPOSURE, CURRENT);
    if (mode <= 0 || t <= 0)
        return 0;
    printf("{\"mode\":%d,\"units\":%d}\n", mode, t);
    fflush(stdout);
    return 1;
}

static int control(void) {
    original = readValue(UVC_EXPOSURE, CURRENT);
    int minTime = readValue(UVC_EXPOSURE, 0x82), maxTime = readValue(UVC_EXPOSURE, 0x83);
    if (readValue(MODE, CURRENT) != AUTO || readValue(MODE, 0x84) != 9 || minTime < 1 ||
        minTime > 83 || maxTime < 125 || original < minTime || original > maxTime ||
        readValue(UVC_EXPOSURE, 0x84) != 1)
        return 0;
    signal(SIGPIPE, SIG_IGN);
    signal(SIGINT, finish);
    signal(SIGHUP, finish);
    signal(SIGTERM, finish);
    // Single-byte commands. EOF, inactivity, timeout, cancellation or any
    // unexpected request ends the experiment and restores the original mode.
    struct pollfd input = {.fd = STDIN_FILENO, .events = POLLIN};
    char c;
    while (!stopping && poll(&input, 1, 48000) > 0 && read(STDIN_FILENO, &c, 1) == 1) {
        if (c == 'Q')
            break;
        if (c == 'A') {
            if (!restore())
                return 0;
        } else if (c == 'B' || c == 'C') {
            int time = c == 'B' ? 83 : 125;
            if (!setValue(MODE, MANUAL))
                return 0;
            changed = 1;
            usleep(80000);
            if (readValue(MODE, CURRENT) != MANUAL || !setValue(UVC_EXPOSURE, time))
                return 0;
            usleep(120000);
            if (readValue(UVC_EXPOSURE, CURRENT) != time)
                return 0;
        } else if (c != '?')
            return 0;
        if (!status())
            return 0;
    }
    return 1;
}
int main(int argc, const char **argv) {
    @autoreleasepool {
        if (!camera()) {
            fprintf(stderr, "No compatible ZET controls\n");
            return 1;
        }
        int ok = argc == 1 ? status() : argc == 2 && !strcmp(argv[1], "bench") && control();
        int restored = restore();
        (*usb)->Release(usb);
        return (ok && restored) ? 0 : 1;
    }
}
