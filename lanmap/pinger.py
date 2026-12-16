"""Ways to check a device: ICMP ping (Windows API or icmplib) and TCP connect."""
from __future__ import annotations

import asyncio
import functools
import sys
import time
from concurrent.futures import ThreadPoolExecutor

from .state import PingResult, Profile

GAP_S = 0.2  # pause between the pings of one check


class PingUnavailable(Exception):
    """Pinging is not possible at all on this machine (for example, no permission)."""


class TcpPinger:
    """Counts a TCP connect to `tcp_port` as a reply. A refused port counts as no reply."""

    async def check(self, ip: str, p: Profile) -> PingResult:
        if not p.tcp_port:
            raise ValueError("A TCP check needs a port")
        rtts = []
        for i in range(p.pings_per_check):
            started = time.perf_counter()
            try:
                _, writer = await asyncio.wait_for(
                    asyncio.open_connection(ip, p.tcp_port), p.timeout_ms / 1000
                )
                rtts.append((time.perf_counter() - started) * 1000)
                writer.close()
            except (OSError, asyncio.TimeoutError):
                pass
            if i < p.pings_per_check - 1:
                await asyncio.sleep(GAP_S)
        avg = sum(rtts) / len(rtts) if rtts else None
        return PingResult(p.pings_per_check, len(rtts), avg)


class IcmpLibPinger:
    """ICMP through icmplib (Linux, macOS). Tries without root first, then with."""

    def __init__(self) -> None:
        self._privileged = False

    async def check(self, ip: str, p: Profile) -> PingResult:
        from icmplib import SocketPermissionError, async_ping

        for _ in range(2):
            try:
                host = await async_ping(
                    ip,
                    count=p.pings_per_check,
                    interval=GAP_S,
                    timeout=p.timeout_ms / 1000,
                    privileged=self._privileged,
                )
            except SocketPermissionError as exc:
                if self._privileged:
                    self._privileged = False
                    raise PingUnavailable(
                        "no permission to send ICMP. Run as root, give the container the "
                        "NET_RAW capability, or allow your group in net.ipv4.ping_group_range."
                    ) from exc
                self._privileged = True
                continue
            received = host.packets_received
            return PingResult(host.packets_sent, received, host.avg_rtt if received else None)
        raise PingUnavailable("could not open an ICMP socket")


@functools.lru_cache(maxsize=1)
def _windows_api():
    import ctypes
    from ctypes import wintypes

    class IP_OPTION_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("Ttl", ctypes.c_ubyte),
            ("Tos", ctypes.c_ubyte),
            ("Flags", ctypes.c_ubyte),
            ("OptionsSize", ctypes.c_ubyte),
            ("OptionsData", ctypes.c_void_p),
        ]

    class ICMP_ECHO_REPLY(ctypes.Structure):
        _fields_ = [
            ("Address", wintypes.ULONG),
            ("Status", wintypes.ULONG),
            ("RoundTripTime", wintypes.ULONG),
            ("DataSize", wintypes.USHORT),
            ("Reserved", wintypes.USHORT),
            ("Data", ctypes.c_void_p),
            ("Options", IP_OPTION_INFORMATION),
        ]

    dll = ctypes.WinDLL("iphlpapi", use_last_error=True)
    dll.IcmpCreateFile.restype = wintypes.HANDLE
    dll.IcmpCloseHandle.argtypes = [wintypes.HANDLE]
    dll.IcmpSendEcho.argtypes = [
        wintypes.HANDLE, wintypes.ULONG, ctypes.c_void_p, wintypes.WORD,
        ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD,
    ]
    dll.IcmpSendEcho.restype = wintypes.DWORD
    return dll, ICMP_ECHO_REPLY


class WindowsIcmpPinger:
    """ICMP echo through the Windows IP Helper API.

    Works without administrator rights (raw sockets, used by icmplib on Windows, need them).
    IPv4 only.
    """

    PAYLOAD = b"lanmap monitor echo request."

    def __init__(self, workers: int = 64) -> None:
        self._pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="ping")

    async def check(self, ip: str, p: Profile) -> PingResult:
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(
            self._pool, self._check_blocking, ip, p.pings_per_check, p.timeout_ms
        )

    def _check_blocking(self, ip: str, count: int, timeout_ms: int) -> PingResult:
        import ctypes
        import socket
        import struct

        try:
            address = struct.unpack("<L", socket.inet_aton(ip))[0]
        except OSError:
            raise ValueError("The Windows ping backend supports IPv4 only") from None

        dll, reply_type = _windows_api()
        handle = dll.IcmpCreateFile()
        if handle is None or handle == ctypes.c_void_p(-1).value:
            raise PingUnavailable("Windows could not open an ICMP handle (IcmpCreateFile failed).")
        buf = ctypes.create_string_buffer(ctypes.sizeof(reply_type) + len(self.PAYLOAD) + 8)
        rtts = []
        try:
            for i in range(count):
                replies = dll.IcmpSendEcho(
                    handle, address, self.PAYLOAD, len(self.PAYLOAD), None, buf, ctypes.sizeof(buf), timeout_ms
                )
                if replies:
                    reply = reply_type.from_buffer(buf)
                    if reply.Status == 0:  # IP_SUCCESS
                        rtts.append(float(reply.RoundTripTime))
                if i < count - 1:
                    time.sleep(GAP_S)
        finally:
            dll.IcmpCloseHandle(handle)
        return PingResult(count, len(rtts), sum(rtts) / len(rtts) if rtts else None)


class DefaultPinger:
    """Picks the right method for the device's survey profile."""

    def __init__(self) -> None:
        self._icmp = WindowsIcmpPinger() if sys.platform == "win32" else IcmpLibPinger()
        self._tcp = TcpPinger()

    async def check(self, ip: str, p: Profile) -> PingResult:
        return await (self._tcp if p.method == "tcp" else self._icmp).check(ip, p)
