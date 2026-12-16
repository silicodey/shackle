// Static links and installation notes also work without the motion libraries.
(() => {
  const $ = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const small = matchMedia('(max-width: 840px)');
  const mobile = /Android|iPhone|iPad/i.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const mac = /Macintosh|Mac OS X/.test(navigator.userAgent);
  const icon = (el, name) => el.querySelector('use').setAttribute('href', '/icons.svg#' + name);

  // Keep a manual choice for Intel Macs. Apple silicon browsers can report Intel.
  const main = $('.get-app');
  if (mobile) {
    main.removeAttribute('data-platform');
    main.href = $('.web').href;
    main.querySelector('span').textContent = 'Connect in browser';
    icon(main, 'globe');
    $('.web').href = '#download';
    $('.web').firstChild.textContent = 'Downloads ';
    icon($('.web'), 'arrow-down');
  } else if (mac) {
    main.dataset.platform = 'mac-arm';
    main.querySelector('span').textContent = 'Download for Mac';
    icon(main, 'apple');
  }

  const nav = $('#nav');
  const menu = $('#toggle-nav');
  const options = $('.platforms');
  function setMenu(open) {
    if (nav.classList.contains('open') === open) return;
    nav.classList.toggle('open', open);
    menu.setAttribute('aria-expanded', String(open));
    icon(menu, open ? 'x' : 'menu');
  }
  menu.addEventListener('click', () => {
    setMenu(!nav.classList.contains('open'));
    if (nav.classList.contains('open')) nav.querySelector('a').focus();
  });
  small.addEventListener('change', () => setMenu(false));
  document.addEventListener('click', event => {
    if (!menu.contains(event.target)) setMenu(false);
    if (!options.querySelector('summary').contains(event.target)) options.open = false;
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (nav.classList.contains('open')) {
      setMenu(false);
      menu.focus();
    }
    if (options.open) {
      options.open = false;
      options.querySelector('summary').focus();
    }
  });
  document.addEventListener('focusin', event => {
    if (!options.contains(event.target)) options.open = false;
    if (!nav.contains(event.target) && !menu.contains(event.target)) setMenu(false);
  });

  // Use the same warning and release URLs in the dialog and the static download section.
  const installer = $('#installer');
  const download = $('#dl-main');
  const notice = $('#download .notice').cloneNode(true);
  download.before(notice);
  if (typeof installer.showModal === 'function') {
    all('[data-platform]').forEach(link => {
      link.addEventListener('click', event => {
        event.preventDefault();
        const target = $('[data-os="' + link.dataset.platform + '"]');
        $('#installer-title').textContent = 'Shackle for ' + target.textContent.trim();
        download.href = target.href;
        download.dataset.placement = link === main ? 'main_button' : 'alt_link';
        if (options.contains(link)) options.querySelector('summary').focus();
        installer.showModal();
      });
    });
    installer.addEventListener('click', event => {
      if (event.target.closest('.close, a')) installer.close();
      else if (event.target === installer) {
        const rect = installer.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right ||
            event.clientY < rect.top || event.clientY > rect.bottom) installer.close();
      }
    });
  }

  // The walkthrough is a local illustration. It never starts a real session.
  const steps = all('.steps button');
  const scenes = all('.scene');
  const play = $('#play');
  let current = 0;
  let timer;
  let paused = false;
  function showStep(index) {
    current = index;
    steps.forEach((step, i) => {
      step.setAttribute('aria-pressed', String(i === index));
      scenes[i].hidden = i !== index;
    });
    if (window.gsap && !reduce.matches) {
      gsap.fromTo(scenes[index], { opacity: 0, y: 10 }, {
        opacity: 1, y: 0, duration: .42, overwrite: true, ease: 'power2.out'
      });
      if (index === 1) {
        gsap.fromTo('.field span', { clipPath: 'inset(0 100% 0 0)' }, {
          clipPath: 'inset(0 0% 0 0)', duration: 1, stagger: 1.1, ease: 'steps(10)', overwrite: true
        });
      }
    }
  }
  function stopTour(pause = false) {
    paused = pause;
    clearInterval(timer);
    timer = null;
    play.querySelector('span').textContent = paused ? 'Resume walkthrough' :
      current === steps.length - 1 ? 'Replay walkthrough' : 'Play walkthrough';
    icon(play, 'circle-play');
  }
  function startTour(resume = false) {
    stopTour();
    if (!resume) showStep(0);
    play.querySelector('span').textContent = 'Pause walkthrough';
    icon(play, 'circle-pause');
    timer = setInterval(() => {
      showStep(current + 1);
      if (current === steps.length - 1) stopTour();
    }, 4200);
  }
  steps.forEach((step, i) => step.addEventListener('click', () => {
    showStep(i);
    stopTour();
  }));
  $('.steps').classList.add('interactive');
  play.hidden = false;
  play.addEventListener('click', () => timer ? stopTour(true) : startTour(paused));
  $('.demo-link').addEventListener('click', () => {
    if (!reduce.matches) startTour();
  });

  const copy = $('#copy-code');
  if (navigator.clipboard) {
    copy.hidden = false;
    copy.addEventListener('click', async () => {
      const code = $('.terminal code');
      try {
        await navigator.clipboard.writeText(code.textContent);
        copy.querySelector('span').textContent = 'Copied';
        icon(copy, 'check');
      } catch {
        window.getSelection().selectAllChildren(code);
        copy.querySelector('span').textContent = 'Select and copy';
      }
      setTimeout(() => {
        icon(copy, 'copy');
        copy.querySelector('span').textContent = 'Copy';
      }, 2400);
    });
  }

  if (!window.gsap) return;
  const motion = gsap.matchMedia();
  motion.add('(prefers-reduced-motion: no-preference)', () => {
    const lenis = window.Lenis && new Lenis({ lerp: .13, autoRaf: true });
    // The platform links use #download as a no-JS fallback. Ignore them
    // when the native dialog already handled the click.
    function followAnchor(event) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target.closest('a[href^="#"]');
      const section = link && document.getElementById(link.hash.slice(1));
      if (!section) return;
      event.preventDefault();
      if (location.hash !== link.hash) history.pushState(null, '', link.hash);
      section.tabIndex = -1;
      section.focus({ preventScroll: true });
      lenis.resize();
      lenis.scrollTo(section);
    }
    if (lenis) document.addEventListener('click', followAnchor);
    if (!location.hash && scrollY === 0) {
      gsap.from('.intro > *', {
        y: 16, opacity: 0, stagger: .065, duration: .68, ease: 'power3.out', clearProps: 'opacity,transform'
      });
      gsap.from('.orbit', { y: 24, opacity: .25, duration: 1, ease: 'power3.out', clearProps: 'opacity,transform' });
    }
    const beam = gsap.fromTo('#beam-light', { attr: { x1: -210, x2: 0 } }, {
      attr: { x1: 1000, x2: 1210 }, duration: 3.6, ease: 'sine.inOut', repeat: -1, repeatDelay: .65
    });
    const visible = new IntersectionObserver(([entry]) => beam.paused(!entry.isIntersecting));
    visible.observe($('.orbit'));

    // Start the reveal only when an element is in view, so long anchor jumps
    // and failed scripts can never leave inaccessible, invisible sections.
    const reveal = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        reveal.unobserve(entry.target);
        gsap.from(entry.target, { opacity: .25, y: 20, duration: .68, ease: 'power3.out', clearProps: 'opacity,transform' });
      }
    });
    all('.reveal').forEach(el => reveal.observe(el));
    return () => {
      visible.disconnect();
      reveal.disconnect();
      document.removeEventListener('click', followAnchor);
      lenis?.destroy();
      stopTour();
    };
  });

  motion.add('(prefers-reduced-motion: no-preference) and (pointer: fine)', () => {
    const controller = new AbortController();
    for (const panel of all('.panel')) {
      panel.addEventListener('pointermove', event => {
        const { left, top } = panel.getBoundingClientRect();
        panel.style.setProperty('--x', (event.clientX - left) + 'px');
        panel.style.setProperty('--y', (event.clientY - top) + 'px');
      }, { signal: controller.signal });
    }
    return () => controller.abort();
  });
})();
