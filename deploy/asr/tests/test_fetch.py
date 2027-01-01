import os
import subprocess

from conftest import FETCH_SCRIPT, sha, write_lock

BODY = bytes(range(256)) * 40


def run(lock, dest, rate="100M"):
    env = {**os.environ, "MIRUNE_ASR_FETCH_RATE": rate}
    return subprocess.run(["sh", FETCH_SCRIPT, str(lock), str(dest)], env=env, capture_output=True, text=True)


def test_fetch_places_verified_files(tmp_path, origin):
    origin.files["/a.bin"] = BODY
    lock = tmp_path / "lock"
    write_lock(lock, [(sha(BODY), len(BODY), "a.bin", f"{origin.base}/a.bin")])
    r = run(lock, tmp_path / "d")
    assert r.returncode == 0, r.stderr
    assert (tmp_path / "d" / "a.bin").read_bytes() == BODY
    assert not (tmp_path / "d" / "a.bin.part").exists()
    # 置いてあれば、取りにいかない
    origin.requests.clear()
    assert run(lock, tmp_path / "d").returncode == 0
    assert origin.requests == []


def test_hash_mismatch_is_not_placed(tmp_path, origin):
    origin.files["/a.bin"] = BODY
    lock = tmp_path / "lock"
    write_lock(lock, [("0" * 64, len(BODY), "a.bin", f"{origin.base}/a.bin")])
    r = run(lock, tmp_path / "d")
    assert r.returncode == 2
    assert not (tmp_path / "d" / "a.bin").exists()
    assert not (tmp_path / "d" / "a.bin.part").exists()  # 次は最初から取り直す


def test_resumes_from_part(tmp_path, origin):
    origin.files["/a.bin"] = BODY
    lock = tmp_path / "lock"
    write_lock(lock, [(sha(BODY), len(BODY), "a.bin", f"{origin.base}/a.bin")])
    d = tmp_path / "d"
    d.mkdir()
    (d / "a.bin.part").write_bytes(BODY[:4000])
    assert run(lock, d).returncode == 0
    assert (d / "a.bin").read_bytes() == BODY
    assert origin.requests == ["bytes=4000-"]


def test_network_failure_exit_code(tmp_path, origin):
    lock = tmp_path / "lock"
    write_lock(lock, [(sha(BODY), len(BODY), "a.bin", f"{origin.base}/missing")])
    assert run(lock, tmp_path / "d").returncode == 4


def test_not_enough_space_exit_code(tmp_path, origin):
    lock = tmp_path / "lock"
    write_lock(lock, [(sha(BODY), 10**15, "a.bin", f"{origin.base}/a.bin")])
    r = run(lock, tmp_path / "d")
    assert r.returncode == 3
    assert origin.requests == []
