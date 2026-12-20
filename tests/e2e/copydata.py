"""One copy of data/ for the e2e scripts (PLAN_IMPROVE 1.10 / L01): sockets (data/tmux/jarvis) and other special files
are skipped — copytree crashed on the tmux socket and left every scenario run unrunnable.
  python3 tests/e2e/copydata.py <src> <dst> [--skip name ...]"""
import os, shutil, stat, sys

def copy_data(src, dst, skip=()):
    def ignore(d, names):
        out = set(n for n in names if n in skip)
        for n in names:
            m = os.lstat(os.path.join(d, n)).st_mode
            if not (stat.S_ISREG(m) or stat.S_ISDIR(m) or stat.S_ISLNK(m)): out.add(n)  # sockets, fifos, devices
        return out
    shutil.copytree(src, dst, ignore=ignore, symlinks=True)

if __name__ == "__main__":
    a = sys.argv[1:]
    skip = a[a.index("--skip") + 1:] if "--skip" in a else []
    copy_data(a[0], a[1], skip)
    print("copied")
