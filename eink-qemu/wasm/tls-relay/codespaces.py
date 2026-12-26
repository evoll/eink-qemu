"""Start the allowlisted relay in a Codespace, or print its emulator URL."""
import argparse
import os
from pathlib import Path
import secrets
import sys
from urllib.parse import urlencode, urlsplit


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", action="store_true", help="print a URL containing the relay token")
    args = parser.parse_args()
    name = os.environ.get("CODESPACE_NAME")
    if not name:
        raise SystemExit("Run this command inside a GitHub Codespace.")
    directory = Path.home() / ".config" / "einkxt-relay"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    token_file = directory / "token"
    try:
        fd = os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        pass
    else:
        with os.fdopen(fd, "w") as stream:
            stream.write(secrets.token_hex(32))
    token = token_file.read_text().strip()
    if len(token) < 32:
        raise SystemExit("Invalid relay token file.")
    if args.url:
        domain = os.environ.get("GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN", "app.github.dev")
        endpoint = f"wss://{name}-8765.{domain}/"
        base = os.environ.get("EINKXT_EMULATOR_URL", "https://evoll.github.io/EInkXT-Emu/").split("#")[0]
        if urlsplit(base).scheme != "https":
            raise SystemExit("EINKXT_EMULATOR_URL must use HTTPS.")
        print(base + "#" + urlencode({"tlsRelay": endpoint, "relayToken": token}))
        return
    env = os.environ.copy()
    env["RELAY_TOKEN"] = token
    env["RELAY_PORT"] = "8765"
    env.setdefault("RELAY_ORIGINS", "https://evoll.github.io")
    env.setdefault("RELAY_HOSTS", ",".join([
        "api-prod.xteink.cc", "overseas-cdn-file.xteink.com",
        "overseas-static-file.xteink.com", "overseas-static-file.oss-ap-southeast-1.aliyuncs.com",
        "github.com", "api.github.com", "raw.githubusercontent.com", "release-assets.githubusercontent.com",
        "objects.githubusercontent.com",
    ]))
    os.execve(sys.executable, [sys.executable, str(Path(__file__).with_name("server.py"))], env)


if __name__ == "__main__":
    main()
