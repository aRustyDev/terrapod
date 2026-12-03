"""Extract a Terraform configuration archive without escaping the work directory."""
import os
import shutil
import stat
import sys
import tarfile
from pathlib import Path, PurePosixPath

MAX_MEMBERS = 50000
MAX_EXTRACTED_BYTES = 1024 * 1024 * 1024


def member_path(root, name):
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or not path.parts:
        raise ValueError("unsafe archive path")
    target = root.joinpath(*path.parts)
    if not target.resolve().is_relative_to(root):
        raise ValueError("archive path escapes work directory")
    return target


def extract(archive, destination):
    root = Path(destination).resolve()
    root.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive, "r:gz") as tar:
        members = []
        total_size = 0
        for member in tar:
            members.append(member)
            total_size += member.size
            if len(members) > MAX_MEMBERS or total_size > MAX_EXTRACTED_BYTES:
                raise ValueError("configuration archive exceeds extraction limits")
        # Materialize links only after regular files. No archive path may be
        # written through a link, even if an earlier member created it.
        links = []
        for member in members:
            if member.isdir() and member.name in ("", ".", "./"):
                continue
            target = member_path(root, member.name)
            if member.issym() or member.islnk():
                links.append((member, target))
                continue
            if not (member.isdir() or member.isfile()):
                raise ValueError("unsupported archive member")
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                if target.is_symlink():
                    raise ValueError("archive directory is a link")
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            source = tar.extractfile(member)
            if source is None:
                raise ValueError("missing archive member")
            with source, target.open("xb") as output:
                shutil.copyfileobj(source, output, 1024 * 1024)
            target.chmod(member.mode & 0o777)
        for member, target in links:
            target.parent.mkdir(parents=True, exist_ok=True)
            if member.issym():
                if PurePosixPath(member.linkname).is_absolute():
                    raise ValueError("absolute archive link")
                resolved = (target.parent / member.linkname).resolve()
                if not resolved.is_relative_to(root):
                    raise ValueError("archive link escapes work directory")
                os.symlink(member.linkname, target)
            else:
                source = member_path(root, member.linkname)
                if source.is_symlink() or not source.is_file():
                    raise ValueError("invalid archive hard link")
                os.link(source, target)
        # Links may point to other links that appeared later in the archive.
        for member, target in links:
            if member.issym() and not target.resolve().is_relative_to(root):
                raise ValueError("archive link escapes work directory")


if __name__ == "__main__":
    extract(sys.argv[1], sys.argv[2])
