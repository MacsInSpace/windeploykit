import http.server, sys, urllib.parse, datetime, os
root, port, log = sys.argv[1], int(sys.argv[2]), sys.argv[3]
class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory=root, **k)
    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == '/imaging-log/ingest':
            q = urllib.parse.parse_qs(u.query)
            with open(log, 'a') as f: f.write(f"{datetime.datetime.now():%H:%M:%S} serial={q.get('serial',[''])[0]} | {q.get('line',[''])[0]}\n")
            self.send_response(200); self.end_headers(); self.wfile.write(b'ok'); return
        return super().do_GET()
    def log_message(self, fmt, *a):
        with open(log + '.access', 'a') as f: f.write(fmt % a + '\n')
http.server.ThreadingHTTPServer(('0.0.0.0', port), H).serve_forever()
