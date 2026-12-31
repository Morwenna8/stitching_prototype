/* What can be placed in a panorama: the options of Exit 12N's "Add a proposal" menu, each
 * with a plain shape made of boxes, sorted into sections of things alike (paths, seating,
 * courts ...), each section in a colour of its own.
 *
 * The options and their names are Exit 12N's (exit12n/40-vote-on-proposals:
 * nyc-proposal-types.json and proposal-families.json). The sections and colours are this
 * project's own: Exit 12N groups the same options by the neighbour each one helps.
 *
 * A shape is a list of boxes: w (across), d (front to back), h (tall), offset by dx / dz
 * and lifted by y, all in metres, the front toward +z. `stretch: 'd'` marks what can be
 * made longer or shorter front to back (the paths, which Exit 12N draws by dragging); a
 * box marked `fixed` keeps its own size then and only moves.
 *
 * `Catalog.menu` is the sections as shown, `Catalog.types` every type by id, including
 * the retired ones: types offered before this list, kept so that what was placed with
 * them still shows. `Catalog.models` is the furniture the voted proposals are drawn with.
 */
window.Catalog = (function () {
  const B = (w, d, h, dx = 0, dz = 0, y = 0) => ({ w, d, h, dx, dz, y });
  const still = (part) => ({ ...part, fixed: true });
  // A round patch, as near as boxes come: three that make an octagon.
  const disc = (r, h = 0.05, dx = 0, dz = 0, y = 0) => [B(2 * r, 0.83 * r, h, dx, dz, y), B(0.83 * r, 2 * r, h, dx, dz, y), B(1.41 * r, 1.41 * r, h, dx, dz, y)];
  const fence = (w, d, h = 1.2, t = 0.08) => [B(w, t, h, 0, d / 2), B(w, t, h, 0, -d / 2), B(t, d, h, w / 2, 0), B(t, d, h, -w / 2, 0)];
  const posts = (w, d, h, t = 0.15, dx = 0, dz = 0, y = 0) => [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([i, j]) => B(t, t, h, dx + (i * w) / 2, dz + (j * d) / 2, y));
  const along = (from, to, n, make) => Array.from({ length: n }, (_, i) => make(n === 1 ? (from + to) / 2 : from + ((to - from) * i) / (n - 1)));
  const strip = (w, long = 12, h = 0.03) => B(w, long, h);

  // Things several options share.
  const bench = (dx = 0, dz = 0) => [B(1.8, 0.55, 0.45, dx, dz), B(1.8, 0.1, 0.85, dx, dz - 0.28)];
  const picnicTable = (dx = 0, dz = 0) => [B(1.8, 0.8, 0.75, dx, dz), B(1.8, 0.3, 0.45, dx, dz + 0.7), B(1.8, 0.3, 0.45, dx, dz - 0.7)];
  const tree = (dx = 0, dz = 0) => [B(0.4, 0.4, 2.5, dx, dz), B(3.5, 3.5, 3.5, dx, dz, 2.5)];
  const planter = () => [B(1.2, 1.2, 0.6), B(1.0, 1.0, 0.5, 0, 0, 0.6)];
  const busShelter = () => [B(4, 0.1, 2.4, 0, -0.7), B(4, 1.5, 0.12, 0, 0, 2.4)];
  const signal = (tall = 3.2) => [B(0.2, 0.2, tall), B(0.4, 0.3, 0.8, 0, 0.25, tall - 0.9)];
  const signOnPole = (dx = 0, dz = 0, tall = 2.9) => [B(0.1, 0.1, tall, dx, dz), B(0.6, 0.05, 0.75, dx, dz + 0.08, tall - 0.8)];
  const curbRamp = () => [B(1.5, 1.2, 0.05), B(1.5, 0.6, 0.1, 0, -0.3), B(0.4, 1.2, 0.12, 0.95), B(0.4, 1.2, 0.12, -0.95)];
  const elevator = () => [B(2.2, 2.2, 3), B(3, 3, 0.15, 0, 0, 3)];
  const racquetCourt = (long, wide, net) => [B(long, wide, 0.03), B(0.05, net, 1.0), B(0.1, 0.1, 1.07, 0, net / 2), B(0.1, 0.1, 1.07, 0, -net / 2)];
  const grill = (dx, dz = 0) => [B(0.1, 0.1, 0.9, dx, dz), B(0.6, 0.45, 0.25, dx, dz, 0.9)];
  const stall = (dx) => [B(2.6, 1, 0.9, dx), B(3, 3, 0.1, dx, 0, 2.4), ...posts(2.8, 2.8, 2.4, 0.08, dx)];
  const tableAndStools = (dx) => [B(0.75, 0.75, 0.75, dx), B(0.35, 0.35, 0.45, dx, 0.75), B(0.35, 0.35, 0.45, dx, -0.75)];
  const tableAndChairs = (dx) => [B(0.8, 0.8, 0.75, dx), B(0.45, 0.45, 0.45, dx - 0.85), B(0.45, 0.45, 0.45, dx + 0.85), B(0.45, 0.45, 0.45, dx, 0.85), B(0.45, 0.45, 0.45, dx, -0.85)];

  // The sections, in the order shown, with the types in each.
  const SECTIONS = [
    { section: 'Paths', color: [30, 120, 210], types: ['add-a-path', 'add-crosswalk', 'widen-sidewalk', 'improve-sidewalk', 'fix-broken-sidewalk', 'improve-accessibility', 'add-stairs', 'boardwalk',
      'jogging-loop', 'add-bike-lane', 'add-protected-bike-lane', 'add-bus-lane', 'add-traffic-calming', 'lower-speed-limit', 'add-tree-lined-street'] },
    { section: 'Seating and shade', color: [201, 120, 40], types: ['add-bench', 'add-seating', 'picnic-table', 'picnic-area', 'barbecue-area', 'pergola', 'shade-sail'] },
    { section: 'Play and fitness', color: [150, 80, 190], types: ['playground', 'swings', 'spray-shower', 'ring-trek', 'climbing-boulder', 'fitness-station', 'ping-pong-table', 'chess-tables'] },
    { section: 'Courts and pitches', color: [86, 180, 233], types: ['basketball-court', 'tennis-court', 'clay-tennis-court', 'pickleball-court', 'handball-court', 'sand-volleyball-court', 'bocce-court', 'mini-pitch', 'skate-park'] },
    { section: 'Greenery', color: [46, 140, 70], types: ['add-tree', 'add-planter-boxes', 'community-garden', 'rain-garden', 'lawn', 'pollinator-meadow'] },
    { section: 'Crossings and signals', color: [205, 60, 55], types: ['fix-dangerous-intersection', 'street-redesign', 'add-pedestrian-signal', 'add-audible-pedestrian-signal', 'fix-signal-timing', 'extend-crossing-time', 'ban-turn-on-red',
      'add-intersection-lighting', 'add-curb-extension', 'add-raised-crosswalk', 'add-pedestrian-refuge-island', 'daylight-this-corner', 'granite-blocks'] },
    { section: 'Accessibility', color: [230, 190, 40], types: ['add-curb-cut', 'fix-curb-cut', 'add-tactile-paving', 'add-accessible-parking-space', 'add-subway-elevator', 'fix-broken-elevator', 'clear-sidewalk-obstruction'] },
    { section: 'Bikes and buses', color: [0, 150, 160], types: ['add-bike-parking', 'add-citibike-station', 'bike-repair-stand', 'add-bus-shelter'] },
    { section: 'Food, art and events', color: [204, 121, 167], types: ['food-truck', 'cafe-kiosk', 'market-stalls', 'public-art', 'performance-stage', 'amphitheater', 'add-pedestrian-plaza'] },
    { section: 'Park facilities', color: [95, 105, 120], types: ['comfort-station', 'drinking-fountain', 'litter-and-recycling-bins', 'wayfinding-sign', 'dog-run', 'scenic-overlook', 'kayak-launch', 'add-pedestrian-bridge'] },
  ];

  // Names say the thing, not "Add" the thing: "Add bench" is shown as "Bench", "Add a path" as
  // "Path". (The names below are Exit 12N's own; only a removal is named by what it does.)
  const plain = (name) => { const s = String(name).replace(/^add\s+(an?\s+)?/i, ''); return s.charAt(0).toUpperCase() + s.slice(1); };
  const item = (type, name, parts, more = {}) => ({ type, name: plain(name), parts, ...more });
  const path = (type, name, parts) => item(type, name, parts, { stretch: 'd', path: true });

  // Every option and its shape.
  const ITEMS = [
      item('granite-blocks', 'Granite blocks', along(-2.4, 2.4, 4, (x) => B(1.0, 0.6, 0.6, x))),
      item('fix-dangerous-intersection', 'Fix dangerous intersection', [...disc(12.5, 0.03), ...signOnPole()]),
      item('add-pedestrian-signal', 'Add pedestrian signal', signal()),
      item('add-curb-extension', 'Add curb extension', [B(6, 3, 0.15)]),
      item('ban-turn-on-red', 'Ban turn on red', signOnPole()),
      item('street-redesign', 'Street redesign', disc(15, 0.03)),
      item('add-pedestrian-bridge', 'Add pedestrian bridge', [B(3, 10, 0.3, 0, 0, 4.5), B(0.08, 10, 1.1, 1.5, 0, 4.8), B(0.08, 10, 1.1, -1.5, 0, 4.8), still(B(2.6, 0.8, 4.5, 0, 4)), still(B(2.6, 0.8, 4.5, 0, -4))], { stretch: 'd' }),
      item('add-tactile-paving', 'Add tactile paving', [B(1.5, 0.6, 0.03), ...along(-0.55, 0.55, 5, (x) => B(0.12, 0.45, 0.03, x, 0, 0.03))]),
      item('add-audible-pedestrian-signal', 'Add audible pedestrian signal', [...signal(), B(0.25, 0.2, 0.3, 0, 0.2, 1.0)]),
      path('add-crosswalk', 'Add crosswalk', [B(3, 10, 0.02), ...along(-4.5, 4.5, 10, (z) => B(3, 0.5, 0.02, 0, z, 0.02))]),
      path('widen-sidewalk', 'Widen sidewalk', [strip(1.5, 12, 0.15)]),
      path('improve-sidewalk', 'Improve sidewalk', [strip(1.5, 12, 0.12), B(0.15, 12, 0.2, 0.83)]),
      path('fix-broken-sidewalk', 'Fix broken sidewalk', [strip(1.5, 12, 0.12)]),
      path('add-a-path', 'Add a path', [strip(2)]),
      path('add-stairs', 'Add stairs', along(-5, 5, 6, (z) => B(2.5, 2, 0.3 * (1 + (z + 5) / 2), 0, z))),
      item('daylight-this-corner', 'Daylight this corner', [B(6, 3, 0.03), ...along(-2.6, 2.6, 4, (x) => B(0.12, 0.12, 0.9, x, 1.4))]),
      item('add-raised-crosswalk', 'Add raised crosswalk', [B(3, 6, 0.1), B(1, 6, 0.05, 2), B(1, 6, 0.05, -2)]),
      path('add-traffic-calming', 'Add traffic calming', [strip(3, 12, 0.02), still(B(3, 1.2, 0.1, 0, -3)), still(B(3, 1.2, 0.1, 0, 3))]),
      path('lower-speed-limit', 'Lower speed limit', [strip(3, 12, 0.02), ...signOnPole(1.8).map(still)]),
      item('fix-curb-cut', 'Fix curb cut', curbRamp()),
      item('add-curb-cut', 'Add curb cut', curbRamp()),
      item('add-subway-elevator', 'Add subway elevator', elevator()),
      item('fix-broken-elevator', 'Fix broken elevator', elevator()),
      item('add-accessible-parking-space', 'Add accessible parking space', [B(2.5, 5.5, 0.02), B(1.5, 5.5, 0.02, 2), B(0.08, 0.08, 2.1, 0, -2.75), B(0.45, 0.05, 0.45, 0, -2.7, 1.7)]),
      item('clear-sidewalk-obstruction', 'Clear sidewalk obstruction', [...disc(1, 0.03), B(0.8, 0.8, 1.0)]),
      path('improve-accessibility', 'Improve accessibility', [strip(1.5, 12, 0.05), B(0.06, 12, 0.06, 0.75, 0, 0.9), still(B(0.06, 0.06, 0.9, 0.75, 5.9)), still(B(0.06, 0.06, 0.9, 0.75, -5.9))]),
      item('bike-repair-stand', 'Bike repair stand', [B(0.15, 0.15, 1.4), B(0.6, 0.1, 0.1, 0, 0, 1.3), B(0.12, 0.12, 0.7, 0.5)]),
      item('add-bike-parking', 'Add bike parking', along(-0.7, 0.7, 3, (x) => B(0.05, 0.8, 0.85, x))),
      item('add-citibike-station', 'Add Citibike station', [B(8, 0.5, 0.1), ...along(-3.3, 3.7, 8, (x) => B(0.3, 0.5, 0.8, x, 0, 0.1)), B(0.5, 0.4, 2.2, -4.2)]),
      path('add-protected-bike-lane', 'Add protected bike lane', [strip(1.8), B(0.5, 12, 0.02, 1.15), ...along(-5, 5, 5, (z) => still(B(0.12, 0.12, 0.9, 1.15, z)))]),
      path('add-bike-lane', 'Add bike lane', [strip(1.5)]),
      item('add-bus-shelter', 'Add bus shelter', [...busShelter(), B(2.5, 0.4, 0.45, 0, -0.4)]),
      path('add-bus-lane', 'Add bus lane', [strip(3.35)]),
      item('fix-signal-timing', 'Fix signal timing', [B(0.25, 0.25, 4), B(0.4, 0.35, 1.1, 0, 0.3, 2.9)]),
      item('add-intersection-lighting', 'Add intersection lighting', [B(0.25, 0.25, 7), B(0.2, 1.6, 0.15, 0, 0.7, 6.9), B(0.4, 0.7, 0.15, 0, 1.5, 6.75)]),
      item('dog-run', 'Dog run', fence(10, 6)),
      item('fitness-station', 'Fitness station', [B(10, 6, 0.03), B(0.1, 0.1, 2.4, -3.85), B(0.1, 0.1, 2.4, -2.15), B(1.7, 0.08, 0.08, -3, 0, 2.35),
        B(0.06, 2, 0.06, -0.3, 0, 1.2), B(0.06, 2, 0.06, 0.3, 0, 1.2), ...posts(0.6, 1.9, 1.2, 0.06), B(0.5, 1.8, 0.45, 3)]),
      item('drinking-fountain', 'Drinking fountain', [B(0.4, 0.4, 0.95), B(0.5, 0.6, 0.12, 0, 0.25, 0.85), B(0.3, 0.15, 0.5, 0, -0.1, 0.95)]),
      path('jogging-loop', 'Jogging loop', [strip(2.5)]),
      item('playground', 'Playground', [B(8, 8, 0.05), B(3, 3, 2.5)]),
      item('swings', 'Swings', [B(6, 4, 0.03), B(4.5, 0.1, 0.1, 0, 0, 2.4), B(0.1, 1.6, 2.4, 2.25), B(0.1, 1.6, 2.4, -2.25),
        ...[-1, 1].flatMap((x) => [B(0.5, 0.2, 0.05, x, 0, 0.5), B(0.03, 0.03, 1.9, x - 0.2, 0, 0.5), B(0.03, 0.03, 1.9, x + 0.2, 0, 0.5)])]),
      item('spray-shower', 'Spray shower', [...disc(4, 0.03), B(0.15, 0.15, 2.6), B(0.6, 0.6, 0.1, 0, 0, 2.6), B(0.12, 0.12, 1.2, 1.8), B(0.12, 0.12, 1.2, -1.8)]),
      item('bocce-court', 'Bocce court', [B(18.3, 4, 0.03), ...fence(18.3, 4, 0.3, 0.15)]),
      item('comfort-station', 'Comfort station', [B(8, 5, 3), B(9, 6, 0.3, 0, 0, 3)]),
      item('add-pedestrian-refuge-island', 'Add pedestrian refuge island', [B(2, 6, 0.15), B(0.3, 0.3, 1.0, 0, 2.6, 0.15), B(0.3, 0.3, 1.0, 0, -2.6, 0.15)]),
      item('extend-crossing-time', 'Extend crossing time', [B(0.2, 0.2, 3.2), B(0.45, 0.3, 0.45, 0, 0.25, 2.5), B(0.45, 0.3, 0.45, 0, 0.25, 2.0)]),
      item('add-bench', 'Add bench', bench()),
      item('add-seating', 'Add seating', [...tableAndChairs(-1.3), ...tableAndChairs(1.3)]),
      item('add-pedestrian-plaza', 'Add pedestrian plaza', [...disc(10), B(0.8, 0.8, 0.6, 9), B(0.8, 0.8, 0.6, -9), B(0.8, 0.8, 0.6, 0, 9), B(0.8, 0.8, 0.6, 0, -9)]),
      item('cafe-kiosk', 'Cafe kiosk', [B(3, 2.5, 2.6), B(3.4, 1.2, 0.1, 0, 1.8, 2.2), B(2, 0.3, 0.1, 0, 1.4, 1.0)]),
      item('ring-trek', 'Ring trek', [...posts(4.4, 1, 2.6, 0.12), B(4.5, 0.1, 0.1, 0, 0.5, 2.5), B(4.5, 0.1, 0.1, 0, -0.5, 2.5), ...along(-1.6, 1.6, 5, (x) => B(0.2, 0.03, 0.5, x, 0, 1.95))]),
      item('climbing-boulder', 'Climbing boulder', [...disc(2.5, 0.03), B(2.8, 2.4, 1.2), B(2, 1.8, 0.9, 0.2, 0, 1.2), B(1.1, 1.0, 0.6, 0.3, 0.1, 2.1)]),
      item('basketball-court', 'Basketball court', [B(20, 12, 0.03), ...[-1, 1].flatMap((s) => [B(0.3, 0.3, 3.05, s * 9.8), B(0.1, 1.8, 1.05, s * 9.4, 0, 2.9)])]),
      item('handball-court', 'Handball court', [B(6.1, 10.4, 0.03), B(6.1, 0.3, 4.9, 0, -5.2)]),
      item('tennis-court', 'Tennis court', racquetCourt(16, 8, 8)),
      item('clay-tennis-court', 'Clay Tennis Court', racquetCourt(16, 8, 8)),
      item('pickleball-court', 'Pickleball court', racquetCourt(18.3, 9.1, 6.1)),
      item('mini-pitch', 'Mini pitch', [B(25, 15, 0.03), ...[-1, 1].flatMap((s) => [B(0.1, 0.1, 2, s * 12.3, 1.5), B(0.1, 0.1, 2, s * 12.3, -1.5), B(0.1, 3.1, 0.1, s * 12.3, 0, 2)])]),
      item('sand-volleyball-court', 'Sand volleyball court', [B(20, 12, 0.05), B(0.12, 0.12, 2.5, 0, 4.6), B(0.12, 0.12, 2.5, 0, -4.6), B(0.05, 9.2, 1.0, 0, 0, 1.45)]),
      item('skate-park', 'Skate park', [B(20, 14, 0.05), B(5, 2.4, 0.6, -6, -5.6), B(5, 1.4, 1.2, -6, -6.1), B(5, 0.6, 1.8, -6, -6.5), B(4, 0.5, 0.4, 3),
        B(4, 0.06, 0.06, 4, 3, 0.4), B(0.06, 0.06, 0.4, 2.2, 3), B(0.06, 0.06, 0.4, 5.8, 3), B(4, 3, 0.5, -3, 2)]),
      item('ping-pong-table', 'Ping-pong table', [B(2.74, 1.525, 0.06, 0, 0, 0.7), ...posts(2.2, 1.1, 0.7, 0.08), B(0.03, 1.83, 0.15, 0, 0, 0.76)]),
      item('chess-tables', 'Chess tables', [...tableAndStools(-1), ...tableAndStools(1)]),
      item('picnic-table', 'Picnic table', picnicTable()),   // this project's own: Exit 12N has the picnic area only
      item('picnic-area', 'Picnic area', [...picnicTable(-2), ...picnicTable(1), B(0.6, 0.6, 1.0, 3.5)]),
      item('lawn', 'Lawn', disc(7.5)),
      item('barbecue-area', 'Barbecue area', [...grill(-3), ...grill(-1.8), ...picnicTable(1.5)]),
      item('performance-stage', 'Performance stage', [B(10, 6, 1.0), B(10, 0.2, 3.5, 0, -2.9, 1.0), B(10, 6, 0.2, 0, 0, 4.5), B(0.2, 0.2, 3.5, 4.9, 2.9, 1.0), B(0.2, 0.2, 3.5, -4.9, 2.9, 1.0)]),
      item('amphitheater', 'Amphitheater', [...disc(3, 0.1, 0, 3), B(8, 0.9, 0.45, 0, -2), B(11, 0.9, 0.9, 0, -3), B(14, 0.9, 1.35, 0, -4),
        ...[-1, 1].flatMap((s) => [B(0.9, 2.5, 0.45, s * 4.45, -0.3), B(0.9, 3.5, 0.9, s * 5.95, -0.8), B(0.9, 4.5, 1.35, s * 7.45, -1.3)])]),
      item('public-art', 'Public art', [B(1.6, 1.6, 0.6), B(0.9, 0.9, 1.6, 0, 0, 0.6), B(1.7, 0.5, 0.5, 0.3, 0, 2.2), B(0.5, 0.5, 0.9, -0.2, 0, 2.7)]),
      item('market-stalls', 'Market stalls', [...stall(-4), ...stall(0), ...stall(4)]),
      item('food-truck', 'Food truck', [B(5, 2.2, 2.5, -0.8, 0, 0.5), B(1.6, 2.2, 1.6, 2.5, 0, 0.5), B(3, 1, 0.08, -0.8, 1.6, 2.3), B(0.8, 2.3, 0.8, -2.2), B(0.8, 2.3, 0.8, 2.3)]),
      item('wayfinding-sign', 'Wayfinding sign', [B(0.9, 0.12, 2.1)]),
      item('add-planter-boxes', 'Add planter boxes', planter()),
      item('rain-garden', 'Rain garden', [...fence(6, 4, 0.15, 0.2), B(1, 1, 0.7, -1.5, 0.5), B(1.2, 1, 0.9, 0.8, -0.6), B(0.8, 0.8, 0.5, 2, 0.8)]),
      item('community-garden', 'Community garden', [...fence(12, 8, 1.0), ...[-3.5, 0, 3.5].flatMap((x) => [B(3, 1.2, 0.4, x, 2), B(3, 1.2, 0.4, x, -2)])]),
      item('add-tree', 'Add tree', tree()),
      path('add-tree-lined-street', 'Add tree-lined street', [strip(1.5, 16), ...[...tree(0, -4), ...tree(0, 4)].map(still)]),
      item('litter-and-recycling-bins', 'Litter and recycling bins', [B(0.6, 0.6, 1.0, -0.4), B(0.6, 0.6, 1.0, 0.4)]),
      item('pollinator-meadow', 'Pollinator meadow', [...disc(6, 0.3), B(1.5, 1.5, 0.5, -2, 1, 0.3), B(1.8, 1.4, 0.7, 1.5, -1.5, 0.3), B(1.2, 1.2, 0.4, 2.5, 2, 0.3)]),
      item('kayak-launch', 'Kayak launch', [B(1.5, 6, 0.2, 0, -2, 0.3), B(6, 3, 0.4, 0, 2.5), B(0.7, 3.5, 0.35, 1.8, 2.5, 0.4)]),
      item('scenic-overlook', 'Scenic overlook', [B(8, 5, 0.4), B(8, 0.06, 0.06, 0, 2.5, 1.4), B(0.06, 5, 0.06, 4, 0, 1.4), B(0.06, 5, 0.06, -4, 0, 1.4), ...along(-4, 4, 5, (x) => B(0.08, 0.08, 1.0, x, 2.5, 0.4))]),
      path('boardwalk', 'Boardwalk', [strip(3, 12, 0.3), B(0.12, 12, 0.12, 1.44, 0, 0.3), B(0.12, 12, 0.12, -1.44, 0, 0.3)]),
      item('pergola', 'Pergola', [...posts(5.6, 3.6, 2.6, 0.2), B(6, 0.15, 0.2, 0, 1.8, 2.6), B(6, 0.15, 0.2, 0, -1.8, 2.6), ...along(-2.7, 2.7, 7, (x) => B(0.1, 4.2, 0.1, x, 0, 2.8)), ...bench()]),
      item('shade-sail', 'Shade sail', [B(0.2, 0.2, 3.5, -3.5, -2.6), B(0.2, 0.2, 3.5, 3.5, -2.6), B(0.2, 0.2, 3.5, 0, 2.4),
        B(6.5, 1.2, 0.06, 0, -2, 3.3), B(4.6, 1.2, 0.06, 0, -0.8, 3.3), B(2.8, 1.2, 0.06, 0, 0.4, 3.3), B(1.2, 1.2, 0.06, 0, 1.6, 3.3)]),
  ];

  // Offered before this list. No longer in the menu; what was placed with them still shows.
  const RETIRED = [
    item('bench', 'Bench', bench(), { color: [201, 120, 40] }),
    item('tree', 'Tree', tree(), { color: [46, 140, 70] }),
    item('planter', 'Planter', planter(), { color: [46, 140, 70] }),
    item('garden', 'Community garden', [B(6, 4, 0.4)], { color: [46, 140, 70] }),
    item('half-court', 'Basketball half court', [B(15, 14, 0.03), B(0.3, 0.3, 3.05, 0, -6.5), B(1.8, 0.1, 1.05, 0, -6.2, 2.9)], { color: [150, 80, 190] }),
    item('bike-path', 'Bike path', [B(2, 12, 0.03)], { color: [30, 120, 210], stretch: 'd' }),
    item('bike-rack', 'Bike rack', [B(2, 0.6, 0.9)], { color: [30, 120, 210] }),
    item('bus-shelter', 'Bus shelter', busShelter(), { color: [30, 120, 210] }),
    item('street-light', 'Street light', [B(0.25, 0.25, 5), B(0.3, 1.0, 0.2, 0, 0.4, 5)], { color: [95, 105, 120] }),
    item('bin', 'Litter bin', [B(0.6, 0.6, 1.0)], { color: [95, 105, 120] }),
  ];

  const made = Object.fromEntries(ITEMS.map((it) => [it.type, it]));
  const types = {};
  const menu = SECTIONS.map(({ section, color, types: ids }) => {
    const items = ids.map((id) => (types[id] = { ...made[id], color, section, path: !!made[id].path }));
    return { section, color, items };
  });
  for (const it of RETIRED) types[it.type] = { ...it, retired: true };

  // The furniture of the voted proposals, by the name of its model in the votes' drawings
  // (pipeline/proposals.py): the same plain boxes as what people place, so that a voted
  // bench and a placed bench look alike. `of` takes a placed type's shape, less the ground
  // slab it starts with where it has one.
  const of = (type, from = 0) => made[type].parts.slice(from);
  const models = {
    'bench': bench(), 'picnic-table': picnicTable(), 'seating-set': tableAndChairs(0), 'chess-table': tableAndStools(0),
    'parasol': [B(0.08, 0.08, 2.3), B(2.6, 2.6, 0.12, 0, 0, 2.3)],
    'planter': planter(), 'raised-bed': [B(3, 1.5, 0.4), B(2.7, 1.2, 0.25, 0, 0, 0.4)],
    'playground': [B(6, 1.5, 0.2), B(1.5, 1.5, 2.5, -2.2), B(2.6, 0.6, 1.2, 0), B(1.2, 1.2, 2, 2.3)],
    'swings': of('swings', 1), 'ring-trek': of('ring-trek'), 'fitness-rig': of('fitness-station', 1), 'boulder': of('climbing-boulder', 3),
    'ping-pong': of('ping-pong-table'),
    'quarter-pipe': [B(5, 2.4, 0.6, 0, 0.9), B(5, 1.4, 1.2, 0, 0.4), B(5, 0.6, 1.8)],
    'skate-ledge': [B(4, 0.5, 0.4)], 'skate-rail': [B(4, 0.06, 0.06, 0, 0, 0.4), B(0.06, 0.06, 0.4, -1.8), B(0.06, 0.06, 0.4, 1.8)],
    'pickleball-net': [B(6.1, 0.05, 0.9), B(0.1, 0.1, 0.95, 3.05), B(0.1, 0.1, 0.95, -3.05)],
    'volleyball-net': [B(0.12, 0.12, 2.5, 4.6), B(0.12, 0.12, 2.5, -4.6), B(9.2, 0.05, 1.0, 0, 0, 1.45)],
    'performance-stage': of('performance-stage'), 'grill': grill(0),
    'bike-rack': along(-0.7, 0.7, 3, (x) => B(0.05, 0.8, 0.85, x)), 'bike-dock': of('add-citibike-station'), 'bus-shelter': of('add-bus-shelter'),
    'repair-stand': of('bike-repair-stand'), 'traffic-light': [B(0.25, 0.25, 4), B(0.4, 0.35, 1.1, 0, 0.3, 2.9)], 'wayfinding-sign': of('wayfinding-sign'),
    'cone': [B(0.4, 0.4, 0.05), B(0.25, 0.25, 0.4, 0, 0, 0.05), B(0.12, 0.12, 0.3, 0, 0, 0.45)], 'barrier': [B(2, 0.5, 0.9)], 'bollard': [B(0.25, 0.25, 0.9)],
    'comfort-station': of('comfort-station'), 'drinking-fountain': of('drinking-fountain'), 'food-truck': of('food-truck'), 'kiosk': of('cafe-kiosk'),
    'lamp': of('add-intersection-lighting'), 'market-stall': stall(0), 'trash-can': [B(0.6, 0.6, 1.0)],
  };

  return { menu, types, models, plain };
})();
