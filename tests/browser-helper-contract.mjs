import { startBrowser } from './lib/cdp-browser.mjs';
import { navigate, evaluate, hoverElement, finishFiniteAnimations, waitFor, freezeAnimationClock, waitForFrames } from './lib/browser-test.mjs';

const browser = await startBrowser();
const { send } = browser;

try {
  await Promise.all(['Page.enable', 'Runtime.enable'].map((method) => send(method)));
  const fixture = encodeURIComponent(`<!doctype html><style>
    @keyframes finite { to { translate: 10px 0; } }
    @keyframes ambient { to { rotate: 1turn; } }
    .finite { animation: finite 10s linear both paused; }
    .ambient { animation: ambient 10s linear infinite paused; }
  </style><main class="scope"><i class="inside finite"></i><i class="ambient"></i></main><i class="outside finite"></i>`);
  await navigate(send, `data:text/html,${fixture}`);
  await waitFor(send, `document.readyState==='complete'&&document.getAnimations().length===3`, 'browser helper animation fixtures');

  if (await evaluate(send, '6 * 7') !== 42) throw new Error('page evaluation did not return its serialized value');
  if (await evaluate(send, `Promise.resolve('ready')`, { awaitPromise: true }) !== 'ready') {
    throw new Error('page evaluation did not await its promise');
  }

  await evaluate(send, `(()=>{throw new Error('page seam exploded')})()`).then(
    () => { throw new Error('page evaluation exception was accepted'); },
    (error) => {
      if (!String(error).includes('page seam exploded')) throw error;
    },
  );

  await waitFor(send, `(()=>{throw new Error('wait seam exploded')})()`, 'impossible wait', 1_000).then(
    () => { throw new Error('wait expression exception was accepted'); },
    (error) => {
      if (!String(error).includes('wait seam exploded')) throw error;
    },
  );

  await send('Runtime.evaluate', { expression: 'new Promise(() => {})', awaitPromise: true }, 100).then(
    () => { throw new Error('unresolved browser command was accepted'); },
    (error) => {
      if (!error.message.includes('Runtime.evaluate: new Promise(() => {})') || !error.stack.includes('browser-helper-contract.mjs')) throw error;
    },
  );
  if (await evaluate(send, '6 * 7') !== 42) throw new Error('timed-out command prevented later protocol work');

  const finished = await finishFiniteAnimations(send, '.scope');
  const states = await evaluate(send, `(()=>Object.fromEntries(['inside','ambient','outside'].map((name)=>[name,document.querySelector('.'+name).getAnimations()[0].playState])))()`);
  if (finished !== 1 || JSON.stringify(states) !== JSON.stringify({ inside: 'finished', ambient: 'paused', outside: 'paused' })) {
    throw new Error(`finite animation scope leaked: ${JSON.stringify({ finished, states })}`);
  }

  await finishFiniteAnimations(send, '.missing').then(
    () => { throw new Error('missing animation scope was accepted'); },
    (error) => {
      if (!String(error).includes('animation scope not found: .missing')) throw error;
    },
  );

  const focused = await evaluate(send, `(()=>{const input=document.createElement('input');document.body.append(input);input.focus();return {document:document.hasFocus(),active:document.activeElement===input,pseudo:input.matches(':focus')}})()`);
  if (!focused.document || !focused.active || !focused.pseudo) throw new Error('debugger target focus does not match CSS focus state');

  // Reproduce a layout shift that leaves the target visible behind a fixed header.
  await evaluate(send, `(() => {
    document.body.style.cssText = 'height:400vh;overflow-anchor:none';
    const header = document.createElement('header');
    header.style.cssText = 'position:fixed;inset:0 0 auto;height:70px;z-index:10';
    const target = document.createElement('button');
    target.id = 'shifted';
    target.style.cssText = 'position:absolute;top:200vh;left:30px;height:20px;width:80px';
    document.body.append(header, target);
    target.scrollIntoView = (options) => {
      delete target.scrollIntoView;
      target.scrollIntoView(options);
      window.scrollBy(0, target.getBoundingClientRect().top - 20);
      if (document.elementFromPoint(50, 30) !== header) throw new Error('expected header to cover target');
    };
  })()`);
  await hoverElement(send, '#shifted', 2000);

  await freezeAnimationClock(send);
  await evaluate(send, `window.heldEffect=document.querySelector('.inside').animate([{opacity:0},{opacity:1}],{duration:500});`);
  await waitForFrames(send);
  const firstTime = await evaluate(send, 'heldEffect.currentTime');
  await waitForFrames(send, 4);
  const held = await evaluate(send, `({time:heldEffect.currentTime,state:heldEffect.playState})`);
  if (held.time !== firstTime || held.state !== 'running') throw new Error('animation clock did not hold the real running effect');
  const phases = await evaluate(send, `(()=>{heldEffect.pause();heldEffect.currentTime=125;const first=getComputedStyle(document.querySelector('.inside')).opacity;heldEffect.currentTime=375;return [first,getComputedStyle(document.querySelector('.inside')).opacity]})()`);
  if (JSON.stringify(phases) !== JSON.stringify(['0.25','0.75'])) throw new Error('held animation could not be sampled at explicit phases');

  console.log('Browser helper contract passed evaluation values, promises, exceptions, and scoped animation behavior.');
} finally {
  await browser.close();
}
