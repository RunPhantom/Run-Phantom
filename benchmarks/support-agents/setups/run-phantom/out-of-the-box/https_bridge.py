"""Transport only. Carries Run Phantom's calls to https://api.openai.com to the judge proxy, as a company's HTTPS proxy with its own certificate would.
Run Phantom has no setting for another OpenAI address. HTTPS_PROXY and NODE_EXTRA_CA_CERTS are read by its runtime, Bun. Bodies pass unchanged.
A network fault, a rate limit or a 5xx answer is tried again up to 5 times. Every other address is refused."""
import http.client, socketserver, ssl, subprocess, sys, threading, time, urllib.error, urllib.request


def start(port, folder, judge):
    """Starts the bridge and returns the environment that points a process to it."""
    key, crt = f"{folder}/bridge.key", f"{folder}/bridge.crt"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "3", "-keyout", key, "-out", crt, "-subj", "/CN=api.openai.com", "-addext", "subjectAltName=DNS:api.openai.com"], check=True, capture_output=True)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(crt, key)

    def ask(body):
        try:
            with urllib.request.urlopen(urllib.request.Request(judge, body, {"Content-Type": "application/json"}), timeout=180) as r: return r.status, r.read()
        except urllib.error.HTTPError as e: return e.code, e.read()
        except (OSError, http.client.HTTPException) as e: return 502, print("bridge:", repr(e), file=sys.stderr) or b'{"error": {"message": "the judge proxy cannot be reached"}}'

    class Bridge(socketserver.StreamRequestHandler):
        def handle(self):
            first = self.rfile.readline()
            if not first.startswith(b"CONNECT api.openai.com:443 "): return print("bridge refused", first, file=sys.stderr)
            while self.rfile.readline().strip(): pass
            self.wfile.write(b"HTTP/1.1 200 OK\r\n\r\n")
            with tls.wrap_socket(self.connection, server_side=True) as link, link.makefile("rb") as sent:
                if not sent.readline().startswith(b"POST /v1/chat/completions "): return
                body = sent.read(int(http.client.parse_headers(sent)["Content-Length"]))
                for wait in (1, 2, 4, 8, 16, 0):
                    status, data = ask(body)
                    if status != 429 and status < 500: break
                    time.sleep(wait)
                link.sendall(f"HTTP/1.1 {status} -\r\nContent-Type: application/json\r\nContent-Length: {len(data)}\r\nConnection: close\r\n\r\n".encode() + data)

    server = socketserver.ThreadingTCPServer(("127.0.0.1", port), Bridge, bind_and_activate=False)
    server.allow_reuse_address = server.daemon_threads = True
    server.server_bind(), server.server_activate()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return {"HTTPS_PROXY": f"http://127.0.0.1:{port}", "NODE_EXTRA_CA_CERTS": crt, "OPENAI_API_KEY": "placeholder-the-proxy-holds-the-key"}
