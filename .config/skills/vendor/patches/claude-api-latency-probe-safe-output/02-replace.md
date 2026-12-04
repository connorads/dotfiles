            # An unwritable, linked or non-regular path fails here, before anything is billed; an earlier run's file is kept.
            import stat
            if os.path.islink(args.json):
                raise OSError("refusing symlinked report output")
            fd = os.open(args.json, os.O_WRONLY | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0), 0o600)
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise OSError("refusing non-regular or hard-linked report output")
            finally:
                os.close(fd)
