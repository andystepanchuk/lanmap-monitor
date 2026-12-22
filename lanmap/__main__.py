"""LAN Map Monitor.

  python -m lanmap                       start the web server
  python -m lanmap set-password admin    set the password of admin (or viewer); it asks for it
"""
import argparse
import getpass
import os
import sys


def set_password_command(username, from_stdin=False, prompt=getpass.getpass, stdin=None):
    from . import auth, db

    db.init_db()
    if from_stdin:
        password = (stdin or sys.stdin).readline().rstrip("\r\n")
    else:
        password = prompt(f"New password for {username}: ")
        if password != prompt("Repeat the password: "):
            print("The two passwords are different. Nothing was changed.")
            return 1
    try:
        with db.connect() as conn:
            auth.set_password(conn, username, password)
    except ValueError as err:
        print(err)
        return 1
    print(f"The password of {username} is set. Signed-in sessions of {username} were ended.")
    return 0


def main(argv=None):
    from . import auth

    parser = argparse.ArgumentParser(prog="python -m lanmap", description=__doc__.strip().splitlines()[0])
    commands = parser.add_subparsers(dest="command")
    setter = commands.add_parser("set-password", help="set the password of a user")
    setter.add_argument("username", choices=auth.USERNAMES)
    setter.add_argument("--stdin", action="store_true", help="read the password from the first line of the input")
    args = parser.parse_args(argv)

    if args.command == "set-password":
        return set_password_command(args.username, from_stdin=args.stdin)

    import uvicorn

    uvicorn.run(
        "lanmap.main:app",
        host=os.environ.get("LANMAP_HOST", "127.0.0.1"),
        port=int(os.environ.get("LANMAP_PORT", "8000")),
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
