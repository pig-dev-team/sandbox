"""List regenerable bytecode inside the image, or filter a local docker save archive."""
import gzip
import hashlib
import io
import json
import os
import posixpath
import re
import shutil
import stat
import sys
import tarfile
import tempfile
from contextlib import contextmanager


def list_bytecode():
    paths = []
    for directory, children, files in os.walk("/"):
        if directory == "/":
            children[:] = [d for d in children if d not in {"dev", "proc", "sys"}]
        for name in files:
            if not name.endswith(".pyc"):
                continue
            path = os.path.join(directory, name)
            if os.path.basename(directory) == "__pycache__":
                match = re.fullmatch(r"(.+)\.(?:cpython|pypy)-[0-9]+(?:\.opt-\w+)?\.pyc", name)
                if not match:
                    continue
                source = os.path.join(os.path.dirname(directory), match[1] + ".py")
            else:
                source = path[:-1]
            if os.path.isfile(source) and stat.S_ISREG(os.lstat(path).st_mode):
                paths.append(path.lstrip("/"))
    json.dump(paths, sys.stdout)


@contextmanager
def open_layer(archive, name):
    with archive.extractfile(name) as blob:
        magic = blob.read(2)
        blob.seek(0)
        if magic == b"\x1f\x8b":
            with tempfile.TemporaryFile() as raw, gzip.GzipFile(fileobj=blob) as gz:
                shutil.copyfileobj(gz, raw, 1024 * 1024)
                raw.seek(0)
                yield raw
        else:
            yield blob


# NumPy imports some of its own test helpers during normal SciPy use.
SCIENTIFIC_PACKAGES = tuple(
    f"{site}/{package}/"
    for site in (
        "usr/local/lib/python3.10/dist-packages",
        "opt/python3.11/lib/python3.11/site-packages",
        "opt/python3.12/lib/python3.12/site-packages",
    )
    for package in ("pandas", "scipy", "matplotlib")
)


def excluded(path, directories):
    if path.startswith(SCIENTIFIC_PACKAGES) and "tests" in path.split("/"):
        return True
    while path:
        if path in directories:
            return True
        path = posixpath.dirname(path)
    return False


def cut_ranges(raw, bytecode, directories):
    cuts = []
    with tarfile.open(fileobj=raw, mode="r:") as layer:
        for entry in layer:
            name = posixpath.normpath(entry.name).lstrip("/")
            if (entry.isfile() and name in bytecode) or excluded(name, directories):
                # Copy the other headers verbatim, including xattrs and sparse metadata.
                cuts.append((entry.offset, layer.offset))
            elif entry.islnk():
                target = posixpath.normpath(entry.linkname).lstrip("/")
                if target in bytecode or excluded(target, directories):
                    raise ValueError(f"Retained hard link {name} needs excluded {target}")
    return cuts


def add_file(output, name, file):
    info = tarfile.TarInfo(name)
    info.size = file.seek(0, os.SEEK_END)
    file.seek(0)
    output.addfile(info, file)


def add_json(output, name, obj):
    add_file(output, name, io.BytesIO(json.dumps(obj).encode()))


def filter_layer(raw, output, name, cuts):
    digest = hashlib.sha256()
    end = raw.seek(0, os.SEEK_END)
    raw.seek(0)
    with tempfile.TemporaryFile() as filtered:
        for start, stop in [*cuts, (end, end)]:
            remaining = start - raw.tell()
            while remaining > 0:
                chunk = raw.read(min(1024 * 1024, remaining))
                if not chunk:
                    raise EOFError(name)
                digest.update(chunk)
                filtered.write(chunk)
                remaining -= len(chunk)
            raw.seek(stop)
        add_file(output, name, filtered)
    return "sha256:" + digest.hexdigest()


def build(source, tag, bytecode_file, paths):
    with open(bytecode_file) as f:
        bytecode = set(json.load(f))
    directories = {p.strip("/") for p in paths}
    with tarfile.open(source, "r:") as archive, tarfile.open(
        fileobj=sys.stdout.buffer, mode="w|", bufsize=1024 * 1024
    ) as output:
        manifest, = json.load(archive.extractfile("manifest.json"))
        config = json.load(archive.extractfile(manifest["Config"]))
        diff_ids = config["rootfs"]["diff_ids"]
        layers = manifest["Layers"]
        if len(layers) != len(diff_ids):
            raise ValueError("Unexpected number of layers in image config")
        names = []
        for i, original in enumerate(layers):
            name = f"layers/{i}.tar"
            names.append(name)
            with open_layer(archive, original) as raw:
                cuts = cut_ranges(raw, bytecode, directories)
                if cuts:
                    diff_ids[i] = filter_layer(raw, output, name, cuts)
                else:
                    add_file(output, name, raw)
        data = json.dumps(config).encode()
        config_name = hashlib.sha256(data).hexdigest() + ".json"
        add_file(output, config_name, io.BytesIO(data))
        add_json(output, "manifest.json", [
            {"Config": config_name, "RepoTags": [tag], "Layers": names}
        ])


if __name__ == "__main__":
    if len(sys.argv) == 1:
        list_bytecode()
    else:
        build(*sys.argv[1:4], sys.argv[4:])
