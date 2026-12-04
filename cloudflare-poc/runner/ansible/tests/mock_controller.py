"""Local-only HTTP controller for disposable Docker integration tests."""
import hashlib,json,os,time
from http.server import BaseHTTPRequestHandler,HTTPServer
archive=open('/fixture/config.tar.gz','rb').read()
state={'targets':None,'artifacts':{},'complete':None}
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def send(self,status,data=b''):
        self.send_response(status); self.end_headers(); self.wfile.write(data)
    def do_GET(self):
        if self.path.endswith('/archive'): self.send(200,archive)
        else: self.send(404)
    def do_POST(self):
        if self.path.endswith('/claim'):
            now=time.time()
            claim={'version':1,'runId':'fixture','attemptId':'fixture','fence':1,'pool':'fixture','leaseToken':'lease','leaseExpiresAt':now+60,'deadlineAt':now+120,'spec':{'archiveSha256':hashlib.sha256(archive).hexdigest(),'imageDigest':'sha256:'+'1'*64,'configDirectory':'.','playbook':'play.yml','inventoryPaths':['inventory.ini'],'declaredInventory':{},'dynamicInventory':False,'inventoryScripts':False,'limit':'','hardLimit':''}}
            self.send(200,json.dumps(claim).encode())
        else: self.send(204)
    def do_PUT(self):
        data=self.rfile.read(int(self.headers.get('Content-Length',0)))
        if self.path.endswith('/targets'): state['targets']=json.loads(data)
        elif '/artifacts/' in self.path: state['artifacts'][self.path.rsplit('/',1)[-1]]=data.decode(errors='replace')
        elif self.path.endswith('/complete'):
            state['complete']=json.loads(data)
            with open('/result/result.json','w') as f: json.dump(state,f)
        self.send(204)
HTTPServer(('0.0.0.0',8080),Handler).serve_forever()
