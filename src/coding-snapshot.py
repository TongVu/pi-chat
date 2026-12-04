# Trusted snapshot preparation; this script runs inside Bubblewrap, never on the host.
import os
import stat
import subprocess
import sys


PRIVATE = {b'.git', b'.pi', b'.ssh', b'.gnupg', b'.aws', b'.azure', b'.config',
           b'.npm', b'.pki', b'.netrc', b'.npmrc', b'.pypirc', b'.git-credentials',
           b'id_rsa', b'id_ed25519'}
MAX_TOTAL = 256 * 1024 * 1024
MAX_FILE = 32 * 1024 * 1024
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def private(part):
    part = part.lower()
    return (part in PRIVATE or part.startswith(b'.env') or b'credential' in part or
            b'secret' in part or part.endswith((b'.pem', b'.key', b'.p12')))


def identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_size,
            info.st_mtime_ns, info.st_ctime_ns)


def copy_file(source_fd, source_dev, parts, remaining):
    parent = os.dup(source_fd)
    try:
        for part in parts[:-1]:
            next_fd = os.open(part, DIRECTORY, dir_fd=parent)
            os.close(parent)
            parent = next_fd
            if os.fstat(parent).st_dev != source_dev:
                return None
        # Check type before opening; a raced FIFO or link must not block or escape.
        before = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
        if (not stat.S_ISREG(before.st_mode) or before.st_dev != source_dev or
                before.st_nlink != 1):
            return None
        with os.fdopen(os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                              dir_fd=parent), 'rb') as src:
            opened = os.fstat(src.fileno())
            if identity(opened) != identity(before):
                raise RuntimeError('Tracked file changed during snapshot')
            if opened.st_size > min(MAX_FILE, remaining):
                raise RuntimeError('Tracked snapshot exceeds its size limit')
            destination = os.path.join(b'/workspace', *parts)
            os.makedirs(os.path.dirname(destination), exist_ok=True)
            with open(destination, 'xb') as out:
                # Bounded even if a concurrent writer grows the file.
                chunk = src.read(opened.st_size + 1)
                if len(chunk) != opened.st_size or identity(os.fstat(src.fileno())) != identity(opened):
                    raise RuntimeError('Tracked file changed during snapshot')
                out.write(chunk)
            os.chmod(destination, 0o755 if opened.st_mode & stat.S_IXUSR else 0o644)
            return opened.st_size
    except FileNotFoundError:
        return None  # A tracked but deleted file has no working copy to include.
    except NotADirectoryError:
        return None  # Links and missing/replaced directories are not traversed.
    finally:
        os.close(parent)


def main():
    git = ['/usr/bin/git', '--no-pager', '--no-replace-objects', '-c',
           'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
    origin = git + ['--git-dir=' + sys.argv[1], '--work-tree=/source']
    # Git reads the original index only; never load an original hook or run a checkout.
    head = subprocess.check_output(origin + ['rev-parse', '--verify', 'HEAD']).strip().decode('ascii')
    with open('/tmp/tracked-paths', 'w+b') as paths:
        subprocess.run(origin + ['ls-files', '--cached', '-z'], stdout=paths, check=True)
        paths.seek(0)
        names = paths.read(4 * 1024 * 1024 + 1)
    if len(names) > 4 * 1024 * 1024 or names.count(b'\0') > 20_000:
        raise RuntimeError('Too many tracked paths for one snapshot')
    source = os.open('/source', DIRECTORY)
    total = omitted = 0
    try:
        for path in sorted(set(names.split(b'\0')) - {b''}):
            parts = path.split(b'/')
            if any(part in (b'', b'.', b'..') or private(part) for part in parts):
                omitted += 1
                continue
            length = copy_file(source, os.fstat(source).st_dev, parts, MAX_TOTAL - total)
            if length is None:
                omitted += 1
            else:
                total += length
    finally:
        os.close(source)
    if subprocess.check_output(origin + ['rev-parse', '--verify', 'HEAD']).strip().decode('ascii') != head:
        raise RuntimeError('HEAD moved during snapshot')

    local = git + ['-C', '/workspace']
    quiet = {'check': True, 'stdout': subprocess.DEVNULL}
    subprocess.run(local + ['init', '--template=', '-q'], **quiet)
    subprocess.run(local + ['add', '-f', '--all', '--', '.'], **quiet)
    subprocess.run(local + ['-c', 'user.name=Snapshot', '-c', 'user.email=snapshot@local.invalid',
                            'commit', '--no-gpg-sign', '--allow-empty', '-qm', 'Worker snapshot'], **quiet)
    base = subprocess.check_output(local + ['rev-parse', 'HEAD']).strip().decode('ascii')
    print(head, base, omitted)


if __name__ == '__main__':
    main()
