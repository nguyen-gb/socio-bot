import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

test('Network UI fixture: F12, context menu, filtering and safe text rendering', {
  skip: process.env.REMOTE_NETWORK_BROWSER_TEST !== '1', timeout: 60_000,
}, async () => {
  // Bundle the actual UI components into a local fixture; no login/profile or live site is touched.
  const esbuild = createRequire(require.resolve('tsx'))('esbuild');
  const result = await esbuild.build({ stdin: { resolveDir: resolve('../web/app/sessions'), loader: 'tsx', contents: `
    import React, {useState,useRef,useCallback} from 'react';
    import {createRoot} from 'react-dom/client';
    import {RemoteNetworkPanel} from './remote-network';
    import {RemoteViewport} from './remote-viewport';
    const rows = [{id:'request1',url:'https://fixture.test/api',method:'POST',resourceType:'Fetch',status:200,ended:true,duration:150,size:24},
      {id:'request2',url:'https://fixture.test/missing',method:'GET',resourceType:'Image',status:404,ended:true}];
    function App() {
      const [open,setOpen]=useState(false); const panel=useRef(null); const shell=useRef(null);
      const launch=useCallback(()=>setOpen(true),[]);
      const send=useCallback(command=>{ const commands=JSON.parse(document.documentElement.dataset.commands??'[]'); commands.push(command); document.documentElement.dataset.commands=JSON.stringify(commands);
        setTimeout(()=>{
          if(command.type==='network') panel.current?.receive({type:'networkState',tabId:'tab',recording:command.action!=='stop',entries:command.action==='stop'||command.action==='clear'?[]:rows});
          if(command.type==='networkDetail') panel.current?.receive({type:'networkDetail',tabId:'tab',requestId:command.requestId,url:rows[0].url,body:'<script>document.documentElement.dataset.injected="yes"</script>',requestHeaders:{'content-type':'application/json'},postData:'{"ok":1}'});
        },0);
      },[]);
      return <div ref={shell} className="remote-shell"><button onClick={launch}>Network</button>
        <RemoteViewport enabled send={send} onOpenNetwork={launch}><div style={{height:400,background:'#eef2f5'}}>Remote viewport fixture</div></RemoteViewport>
        <RemoteNetworkPanel ref={panel} open={open} connected tabId="tab" send={send} onClose={()=>setOpen(false)} container={()=>shell.current??document.body}/>
      </div>;
    }
    createRoot(document.getElementById('root')).render(<App/>);
  ` }, bundle: true, write: false, platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent' });
  const script = result.outputFiles[0].text;
  const server = createServer((request, response) => {
    response.setHeader('content-type', request.url === '/app.js' ? 'application/javascript' : 'text/html');
    response.end(request.url === '/app.js' ? script : '<html><head><meta charset="utf-8"/></head><body><div id="root"></div><script src="/app.js"></script></body></html>');
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const runtimeRequire = createRequire(require.resolve('@socio/browser-runtime'));
  const browser = await runtimeRequire('patchright').chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 1000 } });
    const errors: string[] = []; page.on('pageerror', (error: Error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    const viewport = page.getByRole('application');
    await viewport.focus(); await page.keyboard.press('F12');
    await page.getByText('Network · Tab đang mở', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'https://fixture.test/api', exact: true }).click();
    await page.getByRole('tab', { name: 'Response', exact: true }).click();
    await page.getByText('<script>document.documentElement.dataset.injected="yes"</script>', { exact: true }).waitFor();
    assert.equal(await page.locator('html').getAttribute('data-injected'), null);
    await page.screenshot({ path: resolve(tmpdir(), 'socio-network-ui.png') });
    await page.getByRole('checkbox', { name: 'Chỉ lỗi' }).check();
    assert.equal(await page.getByRole('button', { name: 'https://fixture.test/api', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'https://fixture.test/missing', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await viewport.click({ button: 'right', position: { x: 50, y: 50 } });
    await page.getByText('Mở Network của tab này', { exact: true }).click();
    await page.getByText('Network · Tab đang mở', { exact: true }).waitFor();
    assert.equal(JSON.parse(await page.locator('html').getAttribute('data-commands')).some((command: any) => command.type === 'mouse' && command.button === 'right'), false);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await new Promise<void>(done => server.close(() => done())); }
});
