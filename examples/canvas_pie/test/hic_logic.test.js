const assert = require('node:assert/strict');
const test = require('node:test');

global.window = {};
global.devicePixelRatio = 1;

require('../resources/hic.js');

const runtime = global.window.__HICChartRuntime && global.window.__HICChartRuntime.__test;

test('transitionPhase stages a change as exit, hold, then enter', () => {
  assert.ok(runtime, 'hic.js should expose test helpers');

  assert.deepEqual(runtime.transitionPhase(0, 1000, true), {
    phase: 'exit',
    exitT: 0,
    enterT: 0,
    done: false,
  });

  const midExit = runtime.transitionPhase(210, 1000, true);
  assert.equal(midExit.phase, 'exit');
  assert.equal(midExit.exitT, 0.5);
  assert.equal(midExit.enterT, 0);

  const hold = runtime.transitionPhase(450, 1000, true);
  assert.equal(hold.phase, 'hold');
  assert.equal(hold.exitT, 1);
  assert.equal(hold.enterT, 0);

  const midEnter = runtime.transitionPhase(750, 1000, true);
  assert.equal(midEnter.phase, 'enter');
  assert.equal(midEnter.exitT, 1);
  assert.equal(midEnter.enterT, 0.5);

  assert.deepEqual(runtime.transitionPhase(1100, 1000, true), {
    phase: 'done',
    exitT: 1,
    enterT: 1,
    done: true,
  });
});

test('transitionPhase is static when the chart model has not changed', () => {
  assert.deepEqual(runtime.transitionPhase(0, 1000, false), {
    phase: 'static',
    exitT: 1,
    enterT: 1,
    done: true,
  });
});

test('hitTestRegions returns the topmost rectangle region under a point', () => {
  const regions = [
    { id: 'bottom', kind: 'rect', x: 0, y: 0, w: 100, h: 100 },
    { id: 'top', kind: 'rect', x: 20, y: 20, w: 20, h: 20 },
  ];

  assert.equal(runtime.hitTestRegions(regions, 25, 25).id, 'top');
  assert.equal(runtime.hitTestRegions(regions, 5, 5).id, 'bottom');
  assert.equal(runtime.hitTestRegions(regions, 150, 150), null);
});

test('hitTestRegions supports annular sectors crossing the zero-angle seam', () => {
  const regions = [
    {
      id: 'slice',
      kind: 'annular-sector',
      cx: 50,
      cy: 50,
      innerR: 10,
      outerR: 40,
      start: -Math.PI / 4,
      end: Math.PI / 4,
    },
  ];

  assert.equal(runtime.hitTestRegions(regions, 80, 50).id, 'slice');
  assert.equal(runtime.hitTestRegions(regions, 55, 50), null, 'inside inner radius should miss');
  assert.equal(runtime.hitTestRegions(regions, 50, 90), null, 'outside angular span should miss');
});

test('removeActionUrl URL-encodes ids and preserves existing query params', () => {
  assert.equal(runtime.removeActionUrl('/remove-slice', 'apple pie'), '/remove-slice?id=apple%20pie');
  assert.equal(runtime.removeActionUrl('/remove-slice?source=chart', 'a/b&c'), '/remove-slice?source=chart&id=a%2Fb%26c');
});
