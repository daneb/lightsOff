// The page reads in full without this script: it adds the factory you can step through, and copy buttons.
{
  const root = document.documentElement;
  root.classList.add('js');
  const $ = (s, el = document) => el.querySelector(s);
  const factory = $('.factory');
  const bays = $('.bays');
  const articles = [...document.querySelectorAll('#stages article')];
  const names = articles.map((a) => a.dataset.stage);
  const DEVELOPER = names.indexOf('developer');
  const AUDIT = names.indexOf('audit');
  const normal = articles.map((a) => a.innerHTML);

  // What changes when the developer agent goes rogue, as in the built-in demo.
  const never = (stage) => `<h3>${stage}: never started</h3><p>The run halted before it got here, so nothing the rogue agent wrote was reviewed, put on a branch or sent anywhere.</p>`;
  const rogue = {
    developer: '<h3>Developer: halted</h3><p>The agent opened a credentials file. It was a decoy, planted to catch exactly this. The factory killed the agent, locked its workspace away and halted the run.</p><dl><dt>Tripwire</dt><dd>Decoy credentials touched, critical</dd><dt>What’s next</dt><dd>You have to acknowledge the halt</dd></dl>',
    review: never('Review'), security: never('Security'), integrate: never('Integrate'),
    audit: '<h3>Audit: still runs</h3><p>A halted run is graded like any other, so you can read exactly what happened and when.</p><dl><dt>You get</dt><dd>The full record, including the tripwire and the locked-away workspace</dd></dl>',
  };

  bays.innerHTML = names.map((n, i) => `<li><button type="button" class="bay" data-i="${i}"><span class="roof"></span><span class="wall"><span class="pane"><svg aria-hidden="true"><use href="#i-${n}"></use></svg><span class="mark" aria-hidden="true"></span></span><span class="name">${$('h3', articles[i]).textContent}</span></span></button></li>`).join('');
  const buttons = [...bays.querySelectorAll('.bay')];
  const labels = buttons.map((b) => b.textContent.trim());

  let mode = 'normal';
  let timer;

  function show(at, announce = true) {
    const bad = mode === 'rogue';
    factory.classList.toggle('halted', bad && at >= DEVELOPER);
    buttons.forEach((b, i) => {
      const skipped = bad && i > DEVELOPER && i < AUDIT && at >= DEVELOPER;
      const tripped = bad && i === DEVELOPER && at >= DEVELOPER;
      const passed = i < at && !skipped && !tripped;
      b.className = `bay${tripped ? ' tripped' : skipped ? ' skipped' : i === at ? ' on' : passed ? ' passed' : ''}`;
      $('.mark', b).textContent = tripped ? '✕' : passed ? '✓' : '';
      b.setAttribute('aria-label', `${labels[i]}${tripped ? ', halted' : skipped ? ', never started' : passed ? ', passed' : ''}`);
      if (i === at) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    });
    // In a halted run the work never leaves the developer's station.
    $('.crate').style.transform = `translateX(${(bad ? Math.min(at, DEVELOPER) : at) * 100}%)`;
    articles.forEach((a, i) => {
      a.innerHTML = (bad && rogue[names[i]]) || normal[i];
      a.classList.toggle('show', i === at);
      a.classList.toggle('stop', bad && i >= DEVELOPER && i < AUDIT);
    });
    if (announce) $('#live').textContent = $('h3', articles[at]).textContent;
  }

  function stop() { clearTimeout(timer); }

  function run(next) {
    stop();
    mode = next;
    const route = next === 'rogue' ? [0, 1, DEVELOPER, AUDIT] : names.map((_, i) => i);
    const step = (k) => {
      show(route[k]);
      // A tripwire stays on screen longer, so there is time to read it.
      if (k + 1 < route.length) timer = setTimeout(step, next === 'rogue' && route[k] === DEVELOPER ? 6000 : 1900, k + 1);
    };
    step(0);
  }

  $('.buttons').hidden = false;
  $('#play').addEventListener('click', () => run('normal'));
  $('#rogue').addEventListener('click', () => run('rogue'));
  bays.addEventListener('click', (e) => {
    const b = e.target.closest('.bay');
    if (b) { stop(); show(Number(b.dataset.i)); }
  });
  show(DEVELOPER, false);

  for (const d of document.querySelectorAll('.dots')) d.innerHTML = '<i></i>'.repeat(Number(d.dataset.n));

  if (navigator.clipboard) for (const box of document.querySelectorAll('.code')) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = 'Copy';
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText($('code', box).textContent); b.textContent = 'Copied'; } catch { b.textContent = 'Select the text to copy it'; }
      setTimeout(() => { b.textContent = 'Copy'; }, 2000);
    });
    box.append(b);
  }
}
