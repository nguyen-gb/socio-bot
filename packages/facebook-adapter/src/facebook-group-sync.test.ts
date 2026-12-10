import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { FacebookGroupsAutomation } from './facebook-groups';
import { parseJoinedGroupCount } from './facebook-group-sync';

const scan = new FacebookGroupsAutomation({ mainTimeoutMs: 300, syncQuietMs: 250, syncPollMs: 30, syncTimeoutMs: 7000 });
const slow = new FacebookGroupsAutomation({ mainTimeoutMs: 300, syncQuietMs: 250, syncPollMs: 30, syncTimeoutMs: 1000 });
async function fixture(html: string, run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    await context.addCookies([{ name: 'c_user', value: 'fixture', domain: '.facebook.com', path: '/' }]);
    await context.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<main role="main">${html}</main>` }));
    await run(await context.newPage());
  } finally { await browser.close(); }
}
const sync = (page: Page) => scan.sync({ page, profileId: 'fixture' });

test('parses the joined-group total from Facebook heading text', () => {
  assert.equal(parseJoinedGroupCount("All groups you've joined (243)"), 243);
  assert.equal(parseJoinedGroupCount("All groups you’ve joined (243)"), 243);
  assert.equal(parseJoinedGroupCount("All groups you've joined (1,243)"), 1243);
  assert.equal(parseJoinedGroupCount('Tất cả các nhóm bạn đã tham gia ( 12 )'), 12);
  assert.equal(parseJoinedGroupCount('Tất cả nhóm bạn đã tham gia (50)'), 50);
  assert.equal(parseJoinedGroupCount('Groups you manage (3)'), undefined);
});

test('full sync includes manually joined and unnamed groups, excludes recommendations, feed and navigation', async () => fixture(`
  <a href="/groups/manual/">Manually joined</a><a href="/groups/123/"><img alt="View group" width="50" height="50"></a>
  <a href="/groups/123/?ref=x">View group</a><a href="/groups/manual/posts/42/">Post link</a>
  <section><h2>Suggested groups</h2><a href="/groups/suggested/">Recommendation</a></section>
  <section><a href="/groups/notjoined/">Not joined</a><button>Join group</button></section>
  <nav><a href="/groups/nav/">Sidebar</a></nav><article><a href="/groups/feed/">Feed</a></article>
  <div hidden><a href="/groups/hidden/">Hidden recommendation</a></div>
  <a href="https://evil.test/groups/foreign/">Foreign</a>
`, async page => {
  const result = await sync(page);
  assert.equal(result.ok, true); assert.equal(result.data?.complete, true);
  assert.deepEqual(result.data?.groups, [{ groupUrl: 'https://www.facebook.com/groups/manual/', groupName: 'Manually joined' }, { groupUrl: 'https://www.facebook.com/groups/123/', groupName: null }]);
}));

test('pending group requests are not imported as joined groups', async () => fixture(`
  <section><h2>Pending group requests (1)</h2><a href="/groups/pending/">Pending</a><span>Requested to join</span></section>
  <section><h2>All groups you've joined (2)</h2><a href="/groups/first/">First</a><a href="/groups/second/">Second</a></section>
`, async page => {
  const result = await sync(page);
  assert.equal(result.ok, true);
  assert.deepEqual(result.data?.groups, [
    { groupUrl: 'https://www.facebook.com/groups/first/', groupName: 'First' },
    { groupUrl: 'https://www.facebook.com/groups/second/', groupName: 'Second' },
  ]);
}));

test('sync keeps scrolling until the joined-group heading total is reached', async () => fixture(`
  <section id="joined" style="height:120px;overflow-y:auto">
    <h2>All groups you've joined (3)</h2><div id="rows"></div><div style="height:420px"></div>
  </section>
  <script>
    const list=document.querySelector('#joined'); const rows=document.querySelector('#rows');
    const render=()=>{ const n=list.scrollTop > 100 ? 3 : 1; rows.innerHTML=Array.from({length:n},(_,i)=>'<a href="/groups/target-'+i+'/">Target '+i+'</a>').join(''); };
    render(); list.addEventListener('scroll',render);
  </script>
`, async page => {
  const result = await sync(page);
  assert.equal(result.ok, true);
  assert.equal(result.data?.expectedGroupCount, 3);
  assert.equal(result.data?.targetReached, true);
  assert.equal(result.data?.groupCount, 3);
}));

test('sync returns an explicit incomplete result when a headed list stalls', async () => fixture(`
  <h2>All groups you've joined (243)</h2><a href="/groups/only-one/">Only one</a>
`, async page => {
  const stalledScan = new FacebookGroupsAutomation({ mainTimeoutMs: 300, syncQuietMs: 1000, syncPollMs: 20, syncNoProgressLimit: 3, syncTimeoutMs: 3000 });
  const result = await stalledScan.sync({ page, profileId: 'fixture' });
  assert.equal(result.ok, false);
  assert.equal(result.data?.expectedGroupCount, 243);
  assert.equal(result.data?.groupCount, 1);
  assert.match(String(result.data?.reason), /243/);
}));

test('sync waits through a slow loading indicator rather than calling the first batch complete', async () => fixture(`
  <a href="/groups/first/">First</a><div id="loading" role="progressbar">Loading</div>
  <script>setTimeout(()=>{document.querySelector('main').insertAdjacentHTML('beforeend','<a href="/groups/later/">Later</a>');document.querySelector('#loading').remove()},1000)</script>
`, async page => {
  const result = await sync(page); assert.equal(result.ok, true); assert.equal(result.data?.groupCount, 2);
}));

test('sync traverses more than 40 batches using the list load-more control', async () => fixture(`
  <a href="/groups/0/">Group 0</a><button id="more">See more</button>
  <script>let count=0;document.querySelector('#more').onclick=function(){count++;this.insertAdjacentHTML('beforebegin','<a href="/groups/'+count+'/">Group '+count+'</a>');if(count===45)this.remove()}</script>
`, async page => {
  const result = await sync(page); assert.equal(result.ok, true); assert.equal(result.data?.groupCount, 46);
}));

test('a recommendation See more button does not hide the joined-list pagination', async () => fixture(`
  <section><h2>Suggested groups</h2><a href="/groups/suggested/">Suggested</a><button onclick="window.wrong=true">See more</button></section>
  <section><h2>Your groups</h2><a href="/groups/first/">First</a><button onclick="this.insertAdjacentHTML('beforebegin','&lt;a href=/groups/second/&gt;Second&lt;/a&gt;');this.remove()">See more</button></section>
`, async page => {
  const result = await sync(page); assert.equal(result.ok, true); assert.equal(result.data?.groupCount, 2);
  assert.equal(await page.evaluate('window.wrong'), undefined);
}));

test('Vietnamese group-card overflow menus are not treated as pagination', async () => fixture(`
  <a href="/groups/real/">Real</a><div role="button" aria-label="Xem thêm" aria-haspopup="dialog">Xem thêm</div>
`, async page => {
  const result = await sync(page);
  assert.equal(result.ok, true); assert.equal(result.data?.complete, true); assert.equal(result.data?.groupCount, 1);
}));

test('sync reads a nested virtualized scrolling list and retains earlier groups', async () => fixture(`
  <div id="list" style="height:200px;overflow-y:auto"></div><script>
  const list=document.querySelector('#list');
  function render(){const batch=Math.min(9,Math.floor(list.scrollTop/200));list.innerHTML='<div style="height:'+batch*200+'px"></div>'+Array.from({length:10},(_,i)=>'<a style="display:block;height:20px" href="/groups/'+(batch*10+i)+'/">Group '+(batch*10+i)+'</a>').join('')+'<div style="height:'+((9-batch)*200)+'px"></div>'}
  render();list.addEventListener('scroll',render);
  </script>
`, async page => {
  const result = await sync(page);
  assert.equal(result.ok, true); assert.equal(result.data?.groupCount, 100);
}));

test('sync does not truncate an inventory at 1000 groups', async () => fixture(
  Array.from({ length: 1005 }, (_, i) => `<a href="/groups/${i}/">Group ${i}</a>`).join(' '), async page => {
    const result = await sync(page); assert.equal(result.ok, true); assert.equal(result.data?.groupCount, 1005);
  },
));

test('explicit empty membership is a successful zero, but an unloaded shell is incomplete', async () => {
  await fixture('<p>Bạn chưa tham gia nhóm nào</p>', async page => { const result = await sync(page); assert.equal(result.ok, true); assert.equal(result.data?.groupCount, 0); });
  await fixture('<div></div>', async page => { const result = await slow.sync({ page, profileId: 'fixture' }); assert.equal(result.ok, false); assert.equal(result.data?.complete, false); });
});

test('stalled loading returns partial groups with an explicit incomplete status', async () => fixture(
  '<a href="/groups/known/">Known</a><div role="progressbar">Loading</div>', async page => {
    const result = await slow.sync({ page, profileId: 'fixture' });
    assert.equal(result.ok, false); assert.equal(result.data?.requiresAction, true); assert.equal(result.data?.groupCount, 1); assert.equal(result.data?.complete, false);
  },
));

test('navigation to discovery while syncing cannot import recommendations', async () => fixture(`
  <a href="/groups/real/">Real</a><div role="progressbar">Loading</div>
  <script>setTimeout(()=>{history.replaceState({},'', '/groups/discover/');document.querySelector('main').innerHTML='<a href="/groups/recommended/">Suggested</a>'},4000)</script>
`, async page => {
  const result = await sync(page); assert.equal(result.ok, false); assert.equal(result.data?.groupCount, 1);
  assert.equal((result.data?.groups as any[])[0].groupName, 'Real');
}));

test('sync quickly scrolls to bottom across multi-batch non-virtualized lazy loading (243 groups) without backward sweeps', async () => fixture(`
  <h2>All groups you've joined (243)</h2>
  <div id="list"></div>
  <script>
    const list = document.querySelector('#list');
    let loaded = 0;
    let backwardScrolls = 0;
    let maxSeenTop = 0;
    let loading = false;
    function appendBatch(count) {
      const target = Math.min(243, loaded + count);
      let html = '';
      for (let i = loaded; i < target; i++) {
        html += '<div role="listitem" style="height:90px">'
          + '<a href="/groups/' + (100000 + i) + '/"></a>'
          + '<a href="/groups/' + (100000 + i) + '/">Group ' + i + '</a>'
          + '<a href="/groups/' + (100000 + i) + '/">View group</a>'
          + '</div>';
      }
      loaded = target;
      list.insertAdjacentHTML('beforeend', html);
    }
    appendBatch(20);
    window.addEventListener('scroll', () => {
      const top = document.scrollingElement.scrollTop;
      if (top + 20 < maxSeenTop && loaded < 243) backwardScrolls += 1;
      maxSeenTop = Math.max(maxSeenTop, top);
      const nearBottom = document.scrollingElement.scrollTop + window.innerHeight >= document.scrollingElement.scrollHeight - 40;
      if (nearBottom && !loading && loaded < 243) {
        loading = true;
        setTimeout(() => {
          appendBatch(40);
          loading = false;
        }, 30);
      }
    });
    window.__getBackwardScrolls = () => backwardScrolls;
  </script>
`, async page => {
  const startedAt = Date.now();
  const fastScan = new FacebookGroupsAutomation({ mainTimeoutMs: 500, syncQuietMs: 1500, syncPollMs: 40, syncTimeoutMs: 8000 });
  const result = await fastScan.sync({ page, profileId: 'fixture' });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result.ok, true);
  assert.equal(result.data?.targetReached, true);
  assert.equal(result.data?.expectedGroupCount, 243);
  assert.equal(result.data?.groupCount, 243);
  assert.equal(await page.evaluate('window.__getBackwardScrolls()'), 0);
  assert.ok(elapsedMs < 3500, `Expected fast sync under 3500ms, got ${elapsedMs}ms`);
}));

test('pending group cards with timestamped status text are excluded even outside pending heading', async () => fixture(`
  <h2>All groups you've joined (2)</h2>
  <div role="list">
    <div role="listitem">
      <a href="/groups/pending-1/">Pending Group</a>
      <a href="/groups/pending-1/">View group</a>
      <div><span>Requested to join 26 weeks ago</span></div>
    </div>
    <div role="listitem"><a href="/groups/joined-1/">Joined 1</a></div>
    <div role="listitem"><a href="/groups/joined-2/">Joined 2</a></div>
  </div>
`, async page => {
  const result = await sync(page);
  assert.equal(result.ok, true);
  assert.deepEqual(result.data?.groups, [
    { groupUrl: 'https://www.facebook.com/groups/joined-1/', groupName: 'Joined 1' },
    { groupUrl: 'https://www.facebook.com/groups/joined-2/', groupName: 'Joined 2' },
  ]);
}));

test('hydrating listitem shells keep sync waiting until links populate', async () => fixture(`
  <h2>All groups you've joined (2)</h2>
  <div role="list" id="list">
    <div role="listitem"><a href="/groups/first/">First</a></div>
    <div role="listitem" id="hydrating"><span>Loading card...</span></div>
  </div>
  <script>
    setTimeout(() => {
      document.querySelector('#hydrating').innerHTML = '<a href="/groups/second/">Second</a>';
    }, 500);
  </script>
`, async page => {
  const result = await sync(page);
  assert.equal(result.ok, true);
  assert.equal(result.data?.groupCount, 2);
}));

test('stalled IntersectionObserver recovers via scroll nudge and finishes 100%', async () => fixture(`
  <h2>All groups you've joined (4)</h2>
  <div id="list">
    <div role="listitem" style="height:400px"><a href="/groups/g1/">G1</a></div>
    <div role="listitem" style="height:400px"><a href="/groups/g2/">G2</a></div>
  </div>
  <script>
    let nudged = false;
    let wasAtBottom = false;
    window.addEventListener('scroll', () => {
      const el = document.scrollingElement;
      const atBottom = el.scrollTop + window.innerHeight >= el.scrollHeight - 10;
      if (atBottom) wasAtBottom = true;
      if (wasAtBottom && !atBottom && !nudged) {
        nudged = true;
        setTimeout(() => {
          document.querySelector('#list').insertAdjacentHTML('beforeend',
            '<div role="listitem"><a href="/groups/g3/">G3</a></div><div role="listitem"><a href="/groups/g4/">G4</a></div>');
        }, 40);
      }
    });
  </script>
`, async page => {
  const nudgeScan = new FacebookGroupsAutomation({ mainTimeoutMs: 300, syncQuietMs: 1500, syncPollMs: 30, syncTimeoutMs: 5000 });
  const result = await nudgeScan.sync({ page, profileId: 'fixture' });
  assert.equal(result.ok, true);
  assert.equal(result.data?.groupCount, 4);
  assert.equal(result.data?.targetReached, true);
}));
