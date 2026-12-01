"""Check the Windows launcher, native replay refinement, and cancellation."""
import json
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
LAB = ROOT / "lab"


def wait_for(check, seconds=30):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if result := check():
            return result
        time.sleep(.15)
    raise RuntimeError(f"Timed out waiting for {check.__name__}")


def run(launcher, log):
    def address_line():
        address = re.search(r"http://127\.0\.0\.1:\d+", log.read_text(encoding="utf-8", errors="replace"))
        if not address and launcher.poll() is not None:
            raise RuntimeError(f"The Lab launcher exited with code {launcher.returncode}")
        return address

    base = wait_for(address_line, 180).group()
    token = None

    def request(path, data=None):
        headers = {"X-Raceline-Token": token} if token else {}
        body = json.dumps(data).encode() if data is not None else None
        with urlopen(Request(base + path, data=body, headers=headers), timeout=10) as response:
            return response.read()

    def job():
        return json.loads(request("/api/job"))

    def finished():
        state = job()
        return state if state["status"] != "running" else None

    token = json.loads(request("/api/session"))["token"]
    assert request("/corkscrew.tas").split() == (LAB / "corkscrew-short.tas").read_bytes().split()
    payload = {
        "map": (LAB / "salmon.map").read_text(),
        "course": (LAB / "salmon_skip.course").read_text(),
    }
    inputs = [int(value) for value in (LAB / "con_skip.tas").read_text().split()]
    request("/api/start", dict(payload, incumbent=inputs, width=0, chunk=1, horizon=1000,
                                trials=1000, seed=42, strategy="refine", budget_seconds=0))
    state = wait_for(finished)
    assert state["status"] == "complete", state
    assert state["tas"], state

    request("/api/start", dict(payload, automatic=True, budget_seconds=60))

    def explorer_is_running():
        state = job()
        if state["status"] != "running":
            raise RuntimeError(f"The explorer stopped before cancellation: {state}")
        return "Esplorazione dallo spawn" in state.get("phase", "") and json.loads(request("/api/probe"))["tas"]

    wait_for(explorer_is_running)
    request("/api/cancel", {})
    state = wait_for(finished, 15)
    assert state["reason"] == "user", state
    print("Lab startup, native refinement, and cancellation passed.")


with tempfile.TemporaryDirectory() as folder:
    log = Path(folder) / "lab.log"
    windows = sys.platform == "win32"
    command = (["cmd.exe", "/d", "/c", "call", "Start Raceline Lab.cmd"]
               if windows else [sys.executable, LAB / "lab.py"])
    with log.open("wb") as stream:
        launcher = subprocess.Popen([*command, "--no-browser"], cwd=ROOT,
                                    stdout=stream, stderr=subprocess.STDOUT)
        try:
            run(launcher, log)
        except Exception:
            print(log.read_text(encoding="utf-8", errors="replace"))
            raise
        finally:
            if launcher.poll() is None:
                if windows:
                    subprocess.run(["taskkill", "/pid", str(launcher.pid), "/t", "/f"],
                                   stdout=subprocess.DEVNULL, check=False)
                else:
                    launcher.send_signal(signal.SIGINT)
                launcher.wait(timeout=10)
