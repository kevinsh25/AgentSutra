#!/usr/bin/env python3
# Opens a pseudo-terminal, runs the person's shell on it, and relays bytes. AgentSutra starts this file; nothing
# else does. It uses only the standard library, because the project has no native packages.
#
#   pty-helper.py ROWS COLS SHELL
#
# stdin   bytes typed by the person, written to the terminal
# stdout  bytes the terminal prints
# fd 3    window size changes, one line each: "R <rows> <cols>\n"
# stderr  one line saying why the shell could not start
#
# The working folder and the environment are the ones this program was started with. The shell is started as a
# login shell (its name begins with "-"). When stdin closes or this program is told to stop, the shell and what
# it started in the terminal's process group are hung up and then killed. The exit code is the shell's.
import errno, fcntl, os, select, signal, struct, sys, termios, time

def size(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

def main():
    try:
        rows, cols, shell = max(1, min(int(sys.argv[1]), 500)), max(1, min(int(sys.argv[2]), 1000)), sys.argv[3]
    except (IndexError, ValueError):
        sys.stderr.write('usage: pty-helper.py ROWS COLS SHELL\n')
        return 2
    master, slave = os.openpty()
    size(slave, rows, cols)
    pid = os.fork()
    if pid == 0:
        try:
            os.close(master)
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
            for target in (0, 1, 2):
                os.dup2(slave, target)
            os.closerange(3, 1024)
            os.execv(shell, ['-' + os.path.basename(shell)])
        except BaseException as error:
            try:
                os.write(2, ('could not start ' + os.path.basename(shell) + ': ' + str(error) + '\r\n').encode())
            finally:
                os._exit(127)
    os.close(slave)
    fcntl.fcntl(master, fcntl.F_SETFL, fcntl.fcntl(master, fcntl.F_GETFL) | os.O_NONBLOCK)
    status = {'code': None}

    def reap(block=False):
        if status['code'] is not None:
            return True
        try:
            done, raw = os.waitpid(pid, 0 if block else os.WNOHANG)
        except ChildProcessError:
            status['code'] = 0
            return True
        if done == 0:
            return False
        status['code'] = os.WEXITSTATUS(raw) if os.WIFEXITED(raw) else 128 + os.WTERMSIG(raw)
        return True

    def stop(*_):
        for sig, wait in ((signal.SIGHUP, 0.4), (signal.SIGKILL, 1.0)):
            try:
                os.killpg(pid, sig)
            except OSError:
                pass
            end = time.time() + wait
            while time.time() < end:
                if reap():
                    break
                time.sleep(0.02)
            if status['code'] is not None:
                break
        reap()
        os._exit(status['code'] if status['code'] is not None else 1)

    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(sig, stop)
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)

    pending = b''      # typed bytes the terminal has not taken yet
    control = b''
    watch_in, watch_control = True, True
    while True:
        readers = [master] + ([0] if watch_in else []) + ([3] if watch_control else [])
        try:
            ready, writable, _ = select.select(readers, [master] if pending else [], [], 1.0)
        except InterruptedError:
            continue
        if master in writable and pending:
            try:
                sent = os.write(master, pending)
                pending = pending[sent:]
            except BlockingIOError:
                pass
            except OSError:
                break
        if master in ready:
            try:
                data = os.read(master, 65536)
            except BlockingIOError:
                data = None
            except OSError:
                data = b''
            if data == b'':
                break
            if data:
                view = memoryview(data)
                while view:
                    view = view[os.write(1, view):]
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                stop()
            pending += data
        if 3 in ready:
            data = os.read(3, 4096)
            if not data:
                watch_control = False
            control += data
            while b'\n' in control:
                line, control = control.split(b'\n', 1)
                parts = line.split()
                if len(parts) == 3 and parts[0] == b'R':
                    try:
                        size(master, max(1, min(int(parts[1]), 500)), max(1, min(int(parts[2]), 1000)))
                    except (ValueError, OSError):
                        pass
        if reap():
            # The shell has ended. Pass on what it printed last, even if something it started still holds the terminal.
            try:
                while True:
                    data = os.read(master, 65536)
                    if not data:
                        break
                    os.write(1, data)
            except OSError:
                pass
            break
    try:
        os.close(master)
    except OSError:
        pass
    # The shell has closed the terminal; give it a moment to report its exit code.
    end = time.time() + 1.0
    while not reap() and time.time() < end:
        time.sleep(0.02)
    if status['code'] is None:
        stop()
    return status['code']

if __name__ == '__main__':
    sys.exit(main())
