// Zero-dependency WebGL1 3D Studio Renderer for SHOPNEX Interactive Products

function hexToRgb(hex = '#2874f0') {
  const clean = String(hex).replace('#', '');
  const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean.padEnd(6, '0');
  const n = parseInt(full, 16);
  if (Number.isNaN(n)) return [0.16, 0.45, 0.94];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function mat4Identity() {
  return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
}

function mat4Perspective(fovRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function mat4Mul(a, b) {
  const out = new Float32Array(16);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      out[j * 4 + i] = a[i] * b[j * 4] + a[4 + i] * b[j * 4 + 1] + a[8 + i] * b[j * 4 + 2] + a[12 + i] * b[j * 4 + 3];
    }
  }
  return out;
}

function mat4Transform(tx = 0, ty = 0, tz = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  const cx = Math.cos(rx), sxr = Math.sin(rx);
  const cy = Math.cos(ry), syr = Math.sin(ry);
  const cz = Math.cos(rz), szr = Math.sin(rz);
  // R = Rz * Ry * Rx
  const m00 = cy * cz, m01 = cz * syr * sxr - szr * cx, m02 = cz * syr * cx + szr * sxr;
  const m10 = cy * szr, m11 = szr * syr * sxr + cz * cx, m12 = szr * syr * cx - cz * sxr;
  const m20 = -syr, m21 = cy * sxr, m22 = cy * cx;
  return new Float32Array([
    m00 * sx, m10 * sx, m20 * sx, 0,
    m01 * sy, m11 * sy, m21 * sy, 0,
    m02 * sz, m12 * sz, m22 * sz, 0,
    tx, ty, tz, 1,
  ]);
}

function mat3NormalFromMat4(m) {
  const a00 = m[0], a01 = m[1], a02 = m[2];
  const a10 = m[4], a11 = m[5], a12 = m[6];
  const a20 = m[8], a21 = m[9], a22 = m[10];
  const b01 = a22 * a11 - a12 * a21;
  const b11 = -a22 * a10 + a12 * a20;
  const b21 = a21 * a10 - a11 * a20;
  let det = a00 * b01 + a01 * b11 + a02 * b21;
  if (!det) return new Float32Array([1,0,0, 0,1,0, 0,0,1]);
  det = 1.0 / det;
  return new Float32Array([
    b01 * det, (-a22 * a01 + a02 * a21) * det, (a12 * a01 - a02 * a11) * det,
    b11 * det, (a22 * a00 - a02 * a20) * det, (-a12 * a00 + a02 * a10) * det,
    b21 * det, (-a21 * a00 + a01 * a20) * det, (a11 * a00 - a01 * a10) * det,
  ]);
}

// Geometry Builders (returns { positions, normals, indices })
function buildRoundedBox(w = 1, h = 1, d = 1, r = 0.08, seg = 3) {
  const rad = Math.min(r, w * 0.45, h * 0.45, d * 0.45);
  if (rad <= 0.002) return buildBox(w, h, d);
  const s = Math.max(2, seg);
  const n = s * 2 + 1;
  const hw = w / 2 - rad, hh = h / 2 - rad, hd = d / 2 - rad;
  const positions = [], normals = [], indices = [];
  const faces = [
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
    [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
  ];
  let base = 0;
  for (const [fn, uDir, vDir] of faces) {
    for (let iy = 0; iy < n; iy++) {
      const tv = (iy / (n - 1)) * 2 - 1;
      for (let ix = 0; ix < n; ix++) {
        const tu = (ix / (n - 1)) * 2 - 1;
        const p = [
          fn[0] + uDir[0] * tu + vDir[0] * tv,
          fn[1] + uDir[1] * tu + vDir[1] * tv,
          fn[2] + uDir[2] * tu + vDir[2] * tv,
        ];
        const len = Math.hypot(p[0], p[1], p[2]) || 1;
        const nx = p[0] / len, ny = p[1] / len, nz = p[2] / len;
        const cx = Math.sign(p[0]) * hw, cy = Math.sign(p[1]) * hh, cz = Math.sign(p[2]) * hd;
        positions.push(cx + nx * rad, cy + ny * rad, cz + nz * rad);
        normals.push(nx, ny, nz);
      }
    }
    for (let iy = 0; iy < n - 1; iy++) {
      for (let ix = 0; ix < n - 1; ix++) {
        const a = base + iy * n + ix;
        const b = a + n;
        indices.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
    base += n * n;
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), indices: new Uint16Array(indices) };
}

function buildLathe(points, seg = 32) {
  const positions = [], normals = [], indices = [];
  const count = points.length;
  const tangents = points.map((pt, i) => {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(count - 1, i + 1)];
    const dr = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.hypot(dr, dy) || 1;
    return [dy / len, -dr / len];
  });
  for (let j = 0; j < count; j++) {
    const [r, y] = points[j];
    const [nr, ny] = tangents[j];
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      positions.push(r * ca, y, r * sa);
      normals.push(nr * ca, ny, nr * sa);
    }
  }
  const stride = seg + 1;
  for (let j = 0; j < count - 1; j++) {
    for (let i = 0; i < seg; i++) {
      const a = j * stride + i;
      const b = a + stride;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), indices: new Uint16Array(indices) };
}

function buildBox(w = 1, h = 1, d = 1) {
  const x = w / 2, y = h / 2, z = d / 2;
  const faces = [
    [[0,0,1],  [-x,-y,z], [x,-y,z], [x,y,z], [-x,y,z]],
    [[0,0,-1], [x,-y,-z], [-x,-y,-z], [-x,y,-z], [x,y,-z]],
    [[0,1,0],  [-x,y,z], [x,y,z], [x,y,-z], [-x,y,-z]],
    [[0,-1,0], [-x,-y,-z], [x,-y,-z], [x,-y,z], [-x,-y,z]],
    [[1,0,0],  [x,-y,z], [x,-y,-z], [x,y,-z], [x,y,z]],
    [[-1,0,0], [-x,-y,-z], [-x,-y,z], [-x,y,z], [-x,y,-z]],
  ];
  const positions = [], normals = [], indices = [];
  let offset = 0;
  for (const [n, ...verts] of faces) {
    for (const v of verts) {
      positions.push(v[0], v[1], v[2]);
      normals.push(n[0], n[1], n[2]);
    }
    indices.push(offset, offset + 1, offset + 2, offset, offset + 2, offset + 3);
    offset += 4;
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), indices: new Uint16Array(indices) };
}

function buildSphere(r = 0.5, seg = 22, rings = 14) {
  const positions = [], normals = [], indices = [];
  for (let y = 0; y <= rings; y++) {
    const v = y / rings;
    const phi = v * Math.PI;
    for (let x = 0; x <= seg; x++) {
      const u = x / seg;
      const theta = u * Math.PI * 2;
      const nx = -Math.cos(theta) * Math.sin(phi);
      const ny = Math.cos(phi);
      const nz = Math.sin(theta) * Math.sin(phi);
      positions.push(r * nx, r * ny, r * nz);
      normals.push(nx, ny, nz);
    }
  }
  for (let y = 0; y < rings; y++) {
    for (let x = 0; x < seg; x++) {
      const a = y * (seg + 1) + x;
      const b = a + seg + 1;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), indices: new Uint16Array(indices) };
}

function buildCylinder(rTop = 0.5, rBot = 0.5, h = 1, seg = 28) {
  const positions = [], normals = [], indices = [];
  const half = h / 2;
  // Side
  for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    const slope = (rBot - rTop) / h;
    const ny = slope / Math.hypot(1, slope);
    const nr = 1 / Math.hypot(1, slope);
    positions.push(rTop * ca, half, rTop * sa, rBot * ca, -half, rBot * sa);
    normals.push(ca * nr, ny, sa * nr, ca * nr, ny, sa * nr);
  }
  for (let i = 0; i < seg; i++) {
    const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
    indices.push(a, b, c, b, d, c);
  }
  // Top cap
  const topCenter = positions.length / 3;
  positions.push(0, half, 0); normals.push(0, 1, 0);
  for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    positions.push(rTop * Math.cos(a), half, rTop * Math.sin(a));
    normals.push(0, 1, 0);
  }
  for (let i = 0; i < seg; i++) indices.push(topCenter, topCenter + i + 2, topCenter + i + 1);
  // Bottom cap
  const botCenter = positions.length / 3;
  positions.push(0, -half, 0); normals.push(0, -1, 0);
  for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    positions.push(rBot * Math.cos(a), -half, rBot * Math.sin(a));
    normals.push(0, -1, 0);
  }
  for (let i = 0; i < seg; i++) indices.push(botCenter, botCenter + i + 1, botCenter + i + 2);
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), indices: new Uint16Array(indices) };
}

function buildTorus(R = 0.6, r = 0.14, major = 28, minor = 16, arc = Math.PI * 2) {
  const positions = [], normals = [], indices = [];
  for (let i = 0; i <= major; i++) {
    const u = (i / major) * arc;
    const cu = Math.cos(u), su = Math.sin(u);
    for (let j = 0; j <= minor; j++) {
      const v = (j / minor) * Math.PI * 2;
      const cv = Math.cos(v), sv = Math.sin(v);
      const px = (R + r * cv) * cu;
      const py = (R + r * cv) * su;
      const pz = r * sv;
      positions.push(px, py, pz);
      normals.push(cv * cu, cv * su, sv);
    }
  }
  for (let i = 0; i < major; i++) {
    for (let j = 0; j < minor; j++) {
      const a = i * (minor + 1) + j;
      const b = a + minor + 1;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), indices: new Uint16Array(indices) };
}

export const MODEL_3D_GROUPS = [
  {
    label: 'Clothes & Fashion',
    items: [
      { id: 'tshirt', label: '👕 T-Shirt / Topwear' },
      { id: 'hoodie', label: '🧥 Hoodie / Jacket' },
      { id: 'jeans', label: '👖 Jeans / Trousers' },
      { id: 'dress', label: '👗 Dress / Ethnic' },
      { id: 'sneaker', label: '👟 Sneakers / Shoes' },
      { id: 'cap', label: '🧢 Cap / Hat' },
      { id: 'sunglasses', label: '🕶️ Sunglasses / Eyewear' },
      { id: 'handbag', label: '👜 Handbag / Tote' },
      { id: 'backpack', label: '🎒 Backpack / Bag' },
    ],
  },
  {
    label: 'Electronics & Tech',
    items: [
      { id: 'phone', label: '📱 Smartphone' },
      { id: 'laptop', label: '💻 Laptop / Ultrabook' },
      { id: 'tablet', label: '📲 Tablet / Pad' },
      { id: 'tv', label: '📺 Smart TV / Monitor' },
      { id: 'headphones', label: '🎧 Headphones' },
      { id: 'earbuds', label: '🎵 Earbuds / TWS' },
      { id: 'watch', label: '⌚ Smartwatch / Watch' },
      { id: 'band', label: '🏃 Fitness Band' },
      { id: 'speaker', label: '🔊 Smart Speaker' },
      { id: 'camera', label: '📷 Camera / DSLR' },
      { id: 'keyboard', label: '⌨️ Mechanical Keyboard' },
      { id: 'mouse', label: '🖱️ Wireless Pro Mouse' },
      { id: 'console', label: '🎮 Gaming Console & Pad' },
    ],
  },
  {
    label: 'Medical & Pharmacy',
    items: [
      { id: 'medicine', label: '💊 Medicine Bottle & Tablets' },
      { id: 'syrup', label: '🧴 Cough Syrup & Dosing Cup' },
      { id: 'firstaid', label: '🩹 First-Aid & Medical Kit' },
      { id: 'stethoscope', label: '🩺 Clinical Stethoscope' },
      { id: 'oximeter', label: '📟 Pulse Oximeter' },
      { id: 'thermometer', label: '🌡️ IR Digital Thermometer' },
      { id: 'inhaler', label: '💨 Asthma Inhaler / Spray' },
    ],
  },
  {
    label: 'Home, Beauty & Lifestyle',
    items: [
      { id: 'skincare', label: '🧴 Skincare / Serum' },
      { id: 'perfume', label: '✨ Perfume / Fragrance' },
      { id: 'lamp', label: '💡 Desk Lamp / Lighting' },
      { id: 'chair', label: '🪑 Gaming / Office Chair' },
      { id: 'bottle', label: '🍶 Flask / Water Bottle' },
      { id: 'book', label: '📚 Books & Study Set' },
      { id: 'dumbbell', label: '🏋️ Gym Dumbbell Set' },
      { id: 'coffee', label: '☕ Espresso Coffee Maker' },
      { id: 'guitar', label: '🎸 Acoustic / Studio Guitar' },
      { id: 'box', label: '📦 3D Showcase Cube' },
    ],
  },
];

// Product 3D Part Definitions (each part: { geom, pos, rot, scale, colorType, shininess, explodeVec })
// colorType: 'primary' | 'dark' | 'metal' | 'light' | 'accent' | 'screen' | 'glow' | 'pedestal'
function getModelParts(modelType) {
  const parts = [];
  const add = (geom, pos = [0,0,0], rot = [0,0,0], scale = [1,1,1], colorType = 'primary', shininess = 48, explode = null) => {
    parts.push({
      geom, pos, rot, scale, colorType, shininess,
      explode: explode || [pos[0] * 0.7, pos[1] * 0.7, pos[2] * 0.7],
    });
  };

  // Dark Obsidian Glass Studio Turntable
  add(buildLathe([[0, -1.19], [1.26, -1.19], [1.24, -1.15], [1.20, -1.14], [0, -1.14]], 48), [0, 0, 0], [0,0,0], [1,1,1], 'pedestal', 64, [0, -0.5, 0]);
  add(buildTorus(1.19, 0.010, 48, 10), [0, -1.14, 0], [Math.PI / 2, 0, 0], [1,1,1], 'metal', 100, [0, -0.5, 0]);

  switch (modelType) {
    case 'headphones': {
      // Sony XM5 / AirPods Max Studio Headphones — Matte Leather + Brushed Stainless Steel
      add(buildTorus(0.72, 0.072, 36, 16, Math.PI * 1.06), [0, 0.24, 0], [0, 0, -0.09], [1,1,1], 'dark', 42, [0, 0.75, 0]);
      add(buildTorus(0.65, 0.052, 32, 14, Math.PI * 0.72), [0, 0.24, 0], [0, 0, 0.44], [1,1,1], 'rubber', 18, [0, 0.55, 0]);
      for (const side of [-1, 1]) {
        // Telescoping brushed stainless steel stems
        add(buildLathe([[0.028, -0.26], [0.034, -0.22], [0.034, 0.22], [0.042, 0.26]], 20), [side * 0.71, 0.02, 0], [0, 0, side * -0.10], [1,1,1], 'metal', 112, [side * 0.55, 0.2, 0]);
        // Sculpted Lathe Earcup Outer Shell
        add(buildLathe([[0, -0.10], [0.24, -0.10], [0.35, -0.05], [0.37, 0.05], [0.34, 0.09], [0, 0.09]], 36), [side * 0.72, -0.34, 0], [0, 0, side * -Math.PI / 2], [1, 1, 1.14], 'primary', 76, [side * 0.85, -0.1, 0]);
        // Soft Memory-Foam Leather Cushion
        add(buildTorus(0.27, 0.088, 32, 16), [side * 0.58, -0.34, 0], [0, Math.PI / 2, 0], [1.12, 1, 1], 'rubber', 20, [side * 0.55, -0.1, 0]);
        // Brushed Aluminum Acoustic Trim & Center Cap
        add(buildTorus(0.24, 0.014, 32, 10), [side * 0.825, -0.34, 0], [0, Math.PI / 2, 0], [1.12, 1, 1], 'metal', 115, [side * 1.02, -0.1, 0]);
        add(buildCylinder(0.14, 0.14, 0.025, 28), [side * 0.82, -0.34, 0], [0, 0, side * Math.PI / 2], [1, 1, 1.1], 'metal', 110, [side * 1.1, -0.1, 0]);
        // Subtle power LED dot on right earcup
        if (side === 1) add(buildSphere(0.018, 10, 8), [0.76, -0.58, 0.16], [0,0,0], [1,1,1], 'glow', 100, [0.9, -0.3, 0.2]);
      }
      break;
    }
    case 'phone': {
      // Chamfered Titanium Frame
      add(buildRoundedBox(0.92, 1.82, 0.11, 0.045, 3), [0, 0.02, 0], [0,0,0], [1,1,1], 'metal', 98, [0, 0, -0.25]);
      // Back colored matte glass
      add(buildRoundedBox(0.86, 1.76, 0.04, 0.02, 2), [0, 0.02, -0.05], [0,0,0], [1,1,1], 'primary', 80, [0, 0, -0.65]);
      // Glossy OLED Screen
      add(buildRoundedBox(0.84, 1.72, 0.03, 0.015, 2), [0, 0.02, 0.05], [0,0,0], [1,1,1], 'screen', 120, [0, 0, 0.55]);
      // Dynamic Island
      add(buildRoundedBox(0.26, 0.055, 0.02, 0.01, 2), [0, 0.78, 0.068], [0,0,0], [1,1,1], 'dark', 30, [0, 0.15, 0.7]);
      // Screen UI Accent Cards
      add(buildRoundedBox(0.68, 0.42, 0.015, 0.008, 2), [0, 0.34, 0.068], [0,0,0], [1,1,1], 'glow', 100, [0, 0.1, 0.8]);
      add(buildRoundedBox(0.32, 0.42, 0.015, 0.008, 2), [-0.18, -0.18, 0.068], [0,0,0], [1,1,1], 'accent', 80, [-0.15, 0, 0.8]);
      add(buildRoundedBox(0.32, 0.42, 0.015, 0.008, 2), [0.18, -0.18, 0.068], [0,0,0], [1,1,1], 'light', 60, [0.15, 0, 0.8]);
      // Triple Camera Module on back
      add(buildRoundedBox(0.38, 0.42, 0.05, 0.025, 2), [-0.21, 0.62, -0.08], [0,0,0], [1,1,1], 'dark', 60, [-0.2, 0.2, -0.95]);
      for (const [cx, cy] of [[-0.29, 0.72], [-0.29, 0.52], [-0.12, 0.62]]) {
        add(buildCylinder(0.075, 0.075, 0.05, 20), [cx, cy, -0.11], [Math.PI / 2, 0, 0], [1,1,1], 'metal', 110, [-0.2, 0.2, -1.15]);
        add(buildCylinder(0.048, 0.048, 0.055, 18), [cx, cy, -0.118], [Math.PI / 2, 0, 0], [1,1,1], 'glass', 120, [-0.2, 0.2, -1.2]);
      }
      break;
    }
    case 'laptop': {
      // CNC Aluminum Unibody Base
      add(buildRoundedBox(1.85, 0.09, 1.24, 0.035, 3), [0, -0.46, 0.14], [0,0,0], [1,1,1], 'primary', 85, [0, -0.3, 0.2]);
      // Keyboard deck & glass trackpad
      add(buildRoundedBox(1.56, 0.02, 0.56, 0.01, 2), [0, -0.405, -0.04], [0,0,0], [1,1,1], 'rubber', 24, [0, -0.1, 0.2]);
      add(buildRoundedBox(0.62, 0.015, 0.36, 0.008, 2), [0, -0.406, 0.48], [0,0,0], [1,1,1], 'metal', 75, [0, -0.1, 0.45]);
      // Lid & Glossy Retina Display
      add(buildRoundedBox(1.85, 1.18, 0.06, 0.025, 3), [0, 0.11, -0.58], [-0.22, 0, 0], [1,1,1], 'primary', 85, [0, 0.45, -0.45]);
      add(buildRoundedBox(1.74, 1.06, 0.02, 0.01, 2), [0, 0.11, -0.55], [-0.22, 0, 0], [1,1,1], 'screen', 120, [0, 0.45, -0.2]);
      add(buildRoundedBox(0.75, 0.42, 0.015, 0.008, 2), [-0.36, 0.16, -0.535], [-0.22, 0, 0], [1,1,1], 'glow', 100, [-0.2, 0.5, 0]);
      add(buildRoundedBox(0.65, 0.42, 0.015, 0.008, 2), [0.42, 0.16, -0.535], [-0.22, 0, 0], [1,1,1], 'accent', 90, [0.2, 0.5, 0]);
      break;
    }
    case 'watch': {
      // Sculpted Straps + Stepped Stainless Bezel + Hour Markers + Chrono Pushers
      add(buildRoundedBox(0.46, 0.72, 0.09, 0.03, 2), [0, 0.74, -0.04], [0.18, 0, 0], [1,1,1], 'rubber', 25, [0, 0.75, 0]);
      add(buildRoundedBox(0.46, 0.72, 0.09, 0.03, 2), [0, -0.68, -0.04], [-0.18, 0, 0], [1,1,1], 'rubber', 25, [0, -0.6, 0]);
      add(buildLathe([[0, -0.11], [0.54, -0.11], [0.57, -0.06], [0.57, 0.08], [0.53, 0.12], [0, 0.12]], 40), [0, 0.03, 0], [Math.PI / 2, 0, 0], [1,1,1], 'metal', 112, [0, 0, -0.2]);
      add(buildTorus(0.51, 0.04, 36, 14), [0, 0.03, 0.11], [0,0,0], [1,1,1], 'primary', 95, [0, 0, 0.25]);
      add(buildCylinder(0.47, 0.47, 0.04, 36), [0, 0.03, 0.11], [Math.PI / 2, 0, 0], [1,1,1], 'screen', 120, [0, 0, 0.4]);
      for (const [hx, hy] of [[0, 0.41], [0, -0.35], [0.38, 0.03], [-0.38, 0.03]]) {
        add(buildSphere(0.025, 10, 8), [hx, hy, 0.135], [0,0,0], [1,1,1], 'light', 95, [hx * 1.2, hy * 1.2, 0.55]);
      }
      add(buildRoundedBox(0.04, 0.34, 0.025, 0.008, 2), [0.06, 0.14, 0.14], [0, 0, -0.45], [1,1,1], 'glow', 110, [0, 0, 0.6]);
      add(buildRoundedBox(0.03, 0.24, 0.025, 0.008, 2), [-0.07, 0.09, 0.14], [0, 0, 0.75], [1,1,1], 'accent', 110, [0, 0, 0.65]);
      add(buildCylinder(0.06, 0.06, 0.13, 20), [0.60, 0.03, 0], [0, 0, Math.PI / 2], [1,1,1], 'accent', 100, [0.55, 0, 0]);
      add(buildCylinder(0.04, 0.04, 0.09, 16), [0.55, 0.28, 0], [0, 0, 1.1], [1,1,1], 'metal', 105, [0.55, 0.2, 0]);
      add(buildCylinder(0.04, 0.04, 0.09, 16), [0.55, -0.22, 0], [0, 0, -1.1], [1,1,1], 'metal', 105, [0.55, -0.2, 0]);
      break;
    }
    case 'band': {
      // Curved sport strap
      add(buildTorus(0.68, 0.16, 28, 12), [0, 0, 0], [0, Math.PI / 2, 0], [0.75, 1.1, 1.4], 'dark', 20, [0, 0, -0.35]);
      // AMOLED Pill capsule
      add(buildBox(0.42, 0.96, 0.2), [0, 0.05, 0.54], [0,0,0], [1,1,1], 'primary', 85, [0, 0, 0.45]);
      add(buildBox(0.34, 0.84, 0.04), [0, 0.05, 0.64], [0,0,0], [1,1,1], 'screen', 120, [0, 0, 0.65]);
      add(buildTorus(0.11, 0.02, 24, 10), [0, 0.22, 0.665], [0,0,0], [1,1,1], 'glow', 110, [0, 0.1, 0.8]);
      add(buildBox(0.22, 0.08, 0.02), [0, -0.14, 0.665], [0,0,0], [1,1,1], 'accent', 100, [0, -0.1, 0.8]);
      break;
    }
    case 'sneaker': {
      // Sculpted sneaker profile
      add(buildBox(1.75, 0.22, 0.72), [0, -0.58, 0], [0,0,0], [1,1,1], 'light', 35, [0, -0.45, 0]);
      add(buildBox(1.66, 0.12, 0.68), [0, -0.42, 0], [0,0,0], [1,1,1], 'accent', 40, [0, -0.2, 0]);
      // Upper body + toe box + heel
      add(buildBox(1.38, 0.46, 0.64), [-0.14, -0.14, 0], [0, 0, 0.08], [1,1,1], 'primary', 35, [0, 0.2, 0]);
      add(buildSphere(0.35, 20, 14), [0.52, -0.23, 0], [0,0,0], [1.35, 0.78, 0.92], 'primary', 35, [0.45, 0.1, 0]);
      // Ankle collar & tongue
      add(buildCylinder(0.31, 0.34, 0.42, 22), [-0.52, 0.18, 0], [0,0,0], [1.1, 1, 0.94], 'dark', 22, [-0.35, 0.5, 0]);
      add(buildBox(0.34, 0.42, 0.48), [0.04, 0.16, 0], [0, 0, -0.42], [1,1,1], 'light', 30, [0.1, 0.55, 0]);
      // Side speed stripes
      for (const z of [-0.33, 0.33]) {
        add(buildBox(0.85, 0.11, 0.04), [0.02, -0.12, z], [0, 0, 0.24], [1,1,1], 'glow', 95, [0, 0.2, z * 1.6]);
      }
      break;
    }
    case 'speaker': {
      // Cylindrical Bluetooth speaker
      add(buildCylinder(0.46, 0.46, 1.56, 32), [0, 0, 0], [0, 0, Math.PI / 2], [1,1,1], 'primary', 42, [0, 0, 0]);
      add(buildCylinder(0.48, 0.48, 0.16, 32), [-0.74, 0, 0], [0, 0, Math.PI / 2], [1,1,1], 'dark', 60, [-0.55, 0, 0]);
      add(buildCylinder(0.48, 0.48, 0.16, 32), [0.74, 0, 0], [0, 0, Math.PI / 2], [1,1,1], 'dark', 60, [0.55, 0, 0]);
      // Passive bass radiators with glowing rings
      add(buildTorus(0.34, 0.032, 28, 12), [-0.83, 0, 0], [0, Math.PI / 2, 0], [1,1,1], 'glow', 110, [-0.85, 0, 0]);
      add(buildTorus(0.34, 0.032, 28, 12), [0.83, 0, 0], [0, Math.PI / 2, 0], [1,1,1], 'glow', 110, [0.85, 0, 0]);
      // Top control strip
      add(buildBox(0.54, 0.05, 0.16), [0, 0.46, 0], [0,0,0], [1,1,1], 'metal', 90, [0, 0.5, 0]);
      add(buildSphere(0.05, 12, 10), [-0.14, 0.5, 0], [0,0,0], [1,1,1], 'accent', 90, [-0.14, 0.65, 0]);
      add(buildSphere(0.05, 12, 10), [0.14, 0.5, 0], [0,0,0], [1,1,1], 'glow', 90, [0.14, 0.65, 0]);
      break;
    }
    case 'camera': {
      // Mirrorless Camera Body + Ergonomic Grip + Stepped Lathe Telephoto Lens + Glass Element
      add(buildRoundedBox(1.38, 0.86, 0.52, 0.07, 3), [0, -0.05, -0.1], [0,0,0], [1,1,1], 'dark', 50, [0, 0, -0.35]);
      add(buildRoundedBox(0.36, 0.84, 0.62, 0.09, 3), [0.52, -0.05, 0.02], [0,0,0], [1,1,1], 'rubber', 30, [0.45, 0, -0.2]);
      add(buildRoundedBox(0.52, 0.24, 0.46, 0.05, 2), [0, 0.48, -0.08], [0,0,0], [1,1,1], 'metal', 92, [0, 0.45, -0.2]);
      add(buildCylinder(0.14, 0.14, 0.12, 24), [-0.46, 0.44, -0.08], [0,0,0], [1,1,1], 'metal', 108, [-0.4, 0.55, -0.1]);
      add(buildCylinder(0.09, 0.09, 0.08, 20), [0.48, 0.42, 0.12], [0,0,0], [1,1,1], 'accent', 98, [0.4, 0.55, 0.1]);
      // Stepped Multi-Ring Pro Lens
      add(buildLathe([[0.36, 0], [0.45, 0], [0.45, 0.22], [0.42, 0.24], [0.42, 0.48], [0.39, 0.56], [0.33, 0.56]], 36), [-0.08, -0.05, 0.16], [Math.PI / 2, 0, 0], [1,1,1], 'dark', 75, [-0.08, 0, 0.45]);
      add(buildTorus(0.415, 0.022, 36, 12), [-0.08, -0.05, 0.54], [0,0,0], [1,1,1], 'accent', 110, [-0.08, 0, 0.7]);
      add(buildSphere(0.32, 24, 14), [-0.08, -0.05, 0.62], [0,0,0], [1, 1, 0.35], 'glass', 120, [-0.08, 0, 0.92]);
      break;
    }
    case 'backpack': {
      add(buildRoundedBox(1.12, 1.44, 0.52, 0.14, 3), [0, 0.02, 0], [0,0,0], [1,1,1], 'primary', 24, [0, 0, 0]);
      add(buildRoundedBox(0.88, 0.74, 0.18, 0.06, 2), [0, -0.26, 0.32], [0,0,0], [1,1,1], 'dark', 26, [0, -0.15, 0.55]);
      add(buildRoundedBox(0.76, 0.05, 0.04, 0.015, 2), [0, 0.02, 0.42], [0,0,0], [1,1,1], 'accent', 90, [0, -0.1, 0.7]);
      add(buildTorus(0.18, 0.045, 24, 10, Math.PI), [0, 0.80, -0.05], [0,0,0], [1,1,1], 'metal', 80, [0, 0.75, 0]);
      add(buildRoundedBox(0.18, 1.15, 0.1, 0.03, 2), [-0.34, 0.04, -0.34], [0.1, 0, 0], [1,1,1], 'rubber', 18, [-0.35, 0, -0.55]);
      add(buildRoundedBox(0.18, 1.15, 0.1, 0.03, 2), [0.34, 0.04, -0.34], [0.1, 0, 0], [1,1,1], 'rubber', 18, [0.35, 0, -0.55]);
      break;
    }
    case 'lamp': {
      // Weighted base + lower & upper articulated arms + conical shade + glowing bulb
      add(buildCylinder(0.46, 0.52, 0.1, 28), [0, -0.96, 0.1], [0,0,0], [1,1,1], 'primary', 72, [0, -0.5, 0.1]);
      add(buildCylinder(0.045, 0.045, 0.96, 14), [-0.14, -0.5, -0.08], [0.2, 0, 0.32], [1,1,1], 'metal', 95, [-0.3, -0.1, -0.2]);
      add(buildCylinder(0.04, 0.04, 0.86, 14), [0.05, 0.25, -0.05], [-0.28, 0, -0.45], [1,1,1], 'metal', 95, [0.1, 0.35, -0.1]);
      add(buildSphere(0.09, 16, 12), [-0.3, -0.06, -0.2], [0,0,0], [1,1,1], 'accent', 90, [-0.4, 0, -0.2]);
      add(buildCylinder(0.16, 0.42, 0.42, 28), [0.36, 0.52, 0.12], [0.35, 0, 0.42], [1,1,1], 'primary', 78, [0.45, 0.65, 0.2]);
      add(buildSphere(0.15, 16, 12), [0.39, 0.36, 0.18], [0,0,0], [1,1,1], 'glow', 120, [0.48, 0.45, 0.25]);
      break;
    }
    case 'skincare': {
      // Tray
      add(buildCylinder(0.88, 0.92, 0.08, 32), [0, -0.82, 0], [0,0,0], [1,1,1], 'light', 60, [0, -0.4, 0]);
      // Serum bottle + gold collar + dropper
      add(buildCylinder(0.27, 0.28, 0.86, 28), [-0.28, -0.34, 0.08], [0,0,0], [1,1,1], 'primary', 88, [-0.45, 0, 0.2]);
      add(buildCylinder(0.14, 0.15, 0.14, 22), [-0.28, 0.16, 0.08], [0,0,0], [1,1,1], 'metal', 105, [-0.45, 0.45, 0.2]);
      add(buildCylinder(0.09, 0.11, 0.26, 20), [-0.28, 0.36, 0.08], [0,0,0], [1,1,1], 'dark', 40, [-0.45, 0.75, 0.2]);
      // Cream jar + lid
      add(buildCylinder(0.32, 0.3, 0.42, 28), [0.34, -0.56, -0.05], [0,0,0], [1,1,1], 'light', 75, [0.45, -0.2, -0.1]);
      add(buildCylinder(0.33, 0.33, 0.14, 28), [0.34, -0.28, -0.05], [0,0,0], [1,1,1], 'accent', 90, [0.45, 0.25, -0.1]);
      break;
    }
    case 'tshirt': {
      add(buildRoundedBox(0.92, 1.18, 0.32, 0.08, 3), [0, -0.08, 0], [0,0,0], [1,1,1], 'primary', 26, [0, 0, 0]);
      add(buildRoundedBox(0.94, 0.16, 0.34, 0.04, 2), [0, 0.14, 0], [0,0,0], [1,1,1], 'accent', 38, [0, 0.08, 0.28]);
      add(buildRoundedBox(0.94, 0.08, 0.34, 0.03, 2), [0, -0.66, 0], [0,0,0], [1,1,1], 'dark', 22, [0, -0.42, 0]);
      add(buildTorus(0.22, 0.055, 28, 12), [0, 0.52, 0], [Math.PI / 2, 0, 0], [1,1,1], 'light', 36, [0, 0.48, 0]);
      add(buildRoundedBox(0.46, 0.28, 0.26, 0.06, 2), [-0.62, 0.28, 0], [0, 0, 0.52], [1,1,1], 'primary', 26, [-0.55, 0.25, 0]);
      add(buildRoundedBox(0.46, 0.28, 0.26, 0.06, 2), [0.62, 0.28, 0], [0, 0, -0.52], [1,1,1], 'primary', 26, [0.55, 0.25, 0]);
      add(buildRoundedBox(0.08, 0.29, 0.27, 0.02, 2), [-0.79, 0.18, 0], [0, 0, 0.52], [1,1,1], 'accent', 45, [-0.78, 0.22, 0]);
      add(buildRoundedBox(0.08, 0.29, 0.27, 0.02, 2), [0.79, 0.18, 0], [0, 0, -0.52], [1,1,1], 'accent', 45, [0.78, 0.22, 0]);
      break;
    }
    case 'hoodie': {
      add(buildRoundedBox(0.96, 1.16, 0.42, 0.10, 3), [0, -0.1, 0], [0,0,0], [1,1,1], 'primary', 24, [0, 0, 0]);
      add(buildRoundedBox(0.98, 0.12, 0.44, 0.04, 2), [0, -0.66, 0], [0,0,0], [1,1,1], 'dark', 20, [0, -0.45, 0]);
      add(buildRoundedBox(0.58, 0.34, 0.08, 0.03, 2), [0, -0.34, 0.22], [0,0,0], [1,1,1], 'accent', 32, [0, -0.15, 0.48]);
      // Hood arch & back shell
      add(buildTorus(0.28, 0.11, 24, 12), [0, 0.56, -0.02], [Math.PI / 2.4, 0, 0], [1,1,1], 'dark', 26, [0, 0.55, -0.15]);
      add(buildSphere(0.32, 20, 14), [0, 0.62, -0.18], [0,0,0], [1, 0.9, 0.85], 'primary', 24, [0, 0.7, -0.38]);
      // Drawstrings
      add(buildCylinder(0.018, 0.018, 0.38, 10), [-0.1, 0.3, 0.23], [0, 0, 0.04], [1,1,1], 'light', 60, [-0.12, 0.2, 0.45]);
      add(buildCylinder(0.018, 0.018, 0.38, 10), [0.1, 0.3, 0.23], [0, 0, -0.04], [1,1,1], 'light', 60, [0.12, 0.2, 0.45]);
      // Long sleeves & cuffs
      for (const side of [-1, 1]) {
        add(buildCylinder(0.15, 0.13, 0.82, 18), [side * 0.66, 0.04, 0.04], [0.08, 0, side * -0.44], [1,1,1], 'primary', 24, [side * 0.65, 0.08, 0]);
        add(buildCylinder(0.135, 0.135, 0.1, 18), [side * 0.82, -0.3, 0.07], [0.08, 0, side * -0.44], [1,1,1], 'dark', 22, [side * 0.85, -0.15, 0]);
      }
      break;
    }
    case 'jeans': {
      // Denim waistband + belt buckle + hip yoke + dual legs + ankle cuffs
      add(buildBox(0.92, 0.18, 0.34), [0, 0.68, 0], [0,0,0], [1,1,1], 'dark', 26, [0, 0.52, 0]);
      add(buildBox(0.22, 0.13, 0.37), [0, 0.68, 0], [0,0,0], [1,1,1], 'metal', 95, [0, 0.56, 0.26]);
      add(buildBox(0.90, 0.30, 0.33), [0, 0.45, 0], [0,0,0], [1,1,1], 'primary', 30, [0, 0.28, 0]);
      for (const side of [-1, 1]) {
        add(buildCylinder(0.22, 0.17, 1.18, 22), [side * 0.24, -0.22, 0], [0, 0, side * -0.05], [1,1,1], 'primary', 30, [side * 0.32, -0.15, 0]);
        add(buildCylinder(0.18, 0.18, 0.09, 22), [side * 0.27, -0.82, 0], [0, 0, side * -0.05], [1,1,1], 'light', 35, [side * 0.35, -0.5, 0]);
        add(buildBox(0.24, 0.20, 0.04), [side * 0.26, 0.36, 0.17], [0,0,0], [1,1,1], 'accent', 40, [side * 0.35, 0.25, 0.35]);
      }
      break;
    }
    case 'dress': {
      // Fitted bodice + shoulder straps + waist sash + flared A-line skirt + hem glow
      add(buildBox(0.66, 0.54, 0.30), [0, 0.42, 0], [0,0,0], [1,1,1], 'primary', 36, [0, 0.4, 0]);
      add(buildBox(0.10, 0.22, 0.26), [-0.22, 0.76, 0], [0,0,0], [1,1,1], 'light', 42, [-0.25, 0.65, 0]);
      add(buildBox(0.10, 0.22, 0.26), [0.22, 0.76, 0], [0,0,0], [1,1,1], 'light', 42, [0.25, 0.65, 0]);
      add(buildCylinder(0.35, 0.35, 0.10, 28), [0, 0.12, 0], [0,0,0], [1, 1, 0.55], 'accent', 58, [0, 0.12, 0.3]);
      add(buildCylinder(0.33, 0.86, 0.96, 32), [0, -0.40, 0], [0,0,0], [1, 1, 0.68], 'primary', 38, [0, -0.25, 0]);
      add(buildTorus(0.84, 0.03, 32, 10), [0, -0.86, 0], [Math.PI / 2, 0, 0], [1, 0.68, 1], 'light', 55, [0, -0.58, 0]);
      break;
    }
    case 'cap': {
      // Structured crown dome + seam band + button + curved visor brim
      add(buildSphere(0.58, 28, 16), [0, 0.02, -0.08], [0,0,0], [1, 0.78, 1.05], 'primary', 42, [0, 0.3, 0]);
      add(buildTorus(0.58, 0.03, 28, 10), [0, -0.02, -0.08], [Math.PI / 2, 0, 0], [1, 1.05, 1], 'dark', 26, [0, 0.08, 0]);
      add(buildSphere(0.065, 14, 10), [0, 0.48, -0.08], [0,0,0], [1,1,1], 'accent', 80, [0, 0.68, 0]);
      add(buildBox(0.84, 0.055, 0.64), [0, -0.08, 0.56], [0.14, 0, 0], [1,1,1], 'primary', 46, [0, -0.1, 0.65]);
      add(buildBox(0.80, 0.025, 0.58), [0, -0.11, 0.55], [0.14, 0, 0], [1,1,1], 'dark', 24, [0, -0.2, 0.65]);
      add(buildBox(0.24, 0.16, 0.04), [0, 0.16, 0.48], [-0.24, 0, 0], [1,1,1], 'glow', 95, [0, 0.25, 0.68]);
      break;
    }
    case 'sunglasses': {
      // Dual frames + tinted lenses + metal bridge + temple arms
      for (const side of [-1, 1]) {
        add(buildBox(0.58, 0.38, 0.07), [side * 0.37, 0.04, 0.26], [0, 0, side * -0.04], [1,1,1], 'dark', 65, [side * 0.35, 0.15, 0.4]);
        add(buildBox(0.49, 0.29, 0.085), [side * 0.37, 0.04, 0.26], [0, 0, side * -0.04], [1,1,1], 'screen', 120, [side * 0.35, 0.15, 0.58]);
        add(buildBox(0.055, 0.08, 1.18), [side * 0.67, 0.10, -0.32], [0.04, 0, 0], [1,1,1], 'primary', 72, [side * 0.68, 0.15, -0.2]);
      }
      add(buildBox(1.28, 0.045, 0.05), [0, 0.23, 0.26], [0,0,0], [1,1,1], 'metal', 105, [0, 0.42, 0.45]);
      add(buildBox(0.22, 0.05, 0.06), [0, 0.08, 0.26], [0,0,0], [1,1,1], 'metal', 105, [0, 0.2, 0.45]);
      break;
    }
    case 'handbag': {
      // Structured leather tote + flap + gold lock + dual arched handles
      add(buildBox(1.16, 0.86, 0.46), [0, -0.24, 0], [0,0,0], [1,1,1], 'primary', 52, [0, -0.1, 0]);
      add(buildBox(1.18, 0.28, 0.48), [0, 0.12, 0.02], [0,0,0], [1,1,1], 'accent', 58, [0, 0.2, 0.18]);
      add(buildBox(0.18, 0.14, 0.06), [0, -0.02, 0.27], [0,0,0], [1,1,1], 'metal', 110, [0, 0.08, 0.55]);
      add(buildTorus(0.32, 0.042, 24, 10, Math.PI), [0, 0.26, 0.16], [0,0,0], [1,1,1], 'dark', 40, [0, 0.65, 0.2]);
      add(buildTorus(0.32, 0.042, 24, 10, Math.PI), [0, 0.26, -0.16], [0,0,0], [1,1,1], 'dark', 40, [0, 0.65, -0.2]);
      break;
    }
    case 'tv': {
      add(buildRoundedBox(1.94, 1.10, 0.06, 0.025, 2), [0, 0.24, -0.02], [0,0,0], [1,1,1], 'dark', 45, [0, 0.2, -0.25]);
      add(buildRoundedBox(1.84, 1.00, 0.05, 0.015, 2), [0, 0.24, 0.02], [0,0,0], [1,1,1], 'screen', 120, [0, 0.2, 0.35]);
      add(buildRoundedBox(1.96, 0.045, 0.08, 0.015, 2), [0, -0.31, 0], [0,0,0], [1,1,1], 'metal', 98, [0, -0.15, 0.2]);
      add(buildRoundedBox(0.24, 0.42, 0.08, 0.02, 2), [0, -0.54, -0.05], [0,0,0], [1,1,1], 'metal', 95, [0, -0.4, -0.2]);
      add(buildRoundedBox(0.96, 0.05, 0.44, 0.02, 2), [0, -0.76, 0.02], [0,0,0], [1,1,1], 'primary', 65, [0, -0.62, 0]);
      break;
    }
    case 'tablet': {
      add(buildRoundedBox(1.24, 1.66, 0.06, 0.04, 3), [0, 0.02, 0], [0,0,0], [1,1,1], 'metal', 98, [0, 0, -0.2]);
      add(buildRoundedBox(1.18, 1.60, 0.04, 0.03, 2), [0, 0.02, -0.03], [0,0,0], [1,1,1], 'primary', 72, [0, 0, -0.5]);
      add(buildRoundedBox(1.14, 1.54, 0.04, 0.02, 2), [0, 0.02, 0.03], [0,0,0], [1,1,1], 'screen', 120, [0, 0, 0.45]);
      add(buildCylinder(0.032, 0.032, 1.08, 20), [0.74, 0.02, 0.03], [0,0,0], [1,1,1], 'light', 88, [0.95, 0.05, 0.2]);
      add(buildCylinder(0.005, 0.032, 0.12, 20), [0.74, 0.62, 0.03], [0,0,0], [1,1,1], 'glow', 110, [0.95, 0.45, 0.2]);
      break;
    }
    case 'earbuds': {
      add(buildRoundedBox(0.86, 0.62, 0.44, 0.16, 4), [0, -0.24, 0], [0,0,0], [1,1,1], 'primary', 85, [0, -0.3, 0]);
      add(buildRoundedBox(0.86, 0.24, 0.44, 0.10, 3), [0, 0.26, -0.24], [-0.75, 0, 0], [1,1,1], 'accent', 80, [0, 0.6, -0.4]);
      add(buildRoundedBox(0.76, 0.08, 0.36, 0.03, 2), [0, 0.08, 0], [0,0,0], [1,1,1], 'dark', 35, [0, 0.02, 0]);
      add(buildRoundedBox(0.22, 0.04, 0.04, 0.015, 2), [0, -0.18, 0.22], [0,0,0], [1,1,1], 'glow', 120, [0, -0.2, 0.45]);
      for (const side of [-1, 1]) {
        add(buildCylinder(0.055, 0.04, 0.44, 16), [side * 0.22, 0.32, 0.05], [0.1, 0, side * -0.12], [1,1,1], 'light', 85, [side * 0.42, 0.52, 0.2]);
        add(buildSphere(0.14, 18, 12), [side * 0.19, 0.54, 0.08], [0,0,0], [1,1,1], 'light', 85, [side * 0.42, 0.72, 0.25]);
        add(buildSphere(0.075, 14, 10), [side * 0.11, 0.54, 0.14], [0,0,0], [1,1,1], 'dark', 30, [side * 0.3, 0.72, 0.35]);
      }
      break;
    }
    case 'bottle': {
      // Insulated steel water bottle + tapered neck + loop cap
      add(buildCylinder(0.36, 0.38, 1.32, 28), [0, -0.26, 0], [0,0,0], [1,1,1], 'primary', 76, [0, -0.1, 0]);
      add(buildCylinder(0.39, 0.39, 0.12, 28), [0, -0.88, 0], [0,0,0], [1,1,1], 'metal', 105, [0, -0.52, 0]);
      add(buildCylinder(0.18, 0.36, 0.24, 28), [0, 0.50, 0], [0,0,0], [1,1,1], 'primary', 76, [0, 0.35, 0]);
      add(buildCylinder(0.20, 0.20, 0.18, 24), [0, 0.70, 0], [0,0,0], [1,1,1], 'dark', 40, [0, 0.65, 0]);
      add(buildTorus(0.14, 0.028, 20, 10), [0, 0.88, 0], [0,0,0], [1,1,1], 'metal', 98, [0, 0.9, 0]);
      break;
    }
    case 'chair': {
      // Gaming / Ergonomic office chair: seat + high backrest + bolster + armrests + star base
      add(buildBox(0.96, 0.16, 0.88), [0, -0.24, 0.06], [0,0,0], [1,1,1], 'dark', 32, [0, -0.1, 0.2]);
      add(buildBox(0.84, 1.04, 0.14), [0, 0.36, -0.34], [-0.1, 0, 0], [1,1,1], 'primary', 48, [0, 0.3, -0.35]);
      add(buildBox(0.76, 0.20, 0.16), [0, 0.05, -0.30], [-0.1, 0, 0], [1,1,1], 'accent', 55, [0, 0.1, -0.15]);
      add(buildBox(0.48, 0.22, 0.14), [0, 0.74, -0.36], [-0.1, 0, 0], [1,1,1], 'accent', 55, [0, 0.65, -0.15]);
      for (const side of [-1, 1]) {
        add(buildBox(0.08, 0.32, 0.08), [side * 0.50, -0.08, 0.04], [0,0,0], [1,1,1], 'metal', 95, [side * 0.55, 0, 0]);
        add(buildBox(0.12, 0.06, 0.48), [side * 0.50, 0.10, 0.08], [0,0,0], [1,1,1], 'dark', 30, [side * 0.65, 0.15, 0]);
      }
      add(buildCylinder(0.075, 0.085, 0.58, 18), [0, -0.58, 0.04], [0,0,0], [1,1,1], 'metal', 100, [0, -0.45, 0]);
      add(buildBox(1.16, 0.07, 0.12), [0, -0.88, 0.04], [0, 0.4, 0], [1,1,1], 'metal', 95, [0, -0.7, 0]);
      add(buildBox(0.12, 0.07, 1.16), [0, -0.88, 0.04], [0, 0.4, 0], [1,1,1], 'metal', 95, [0, -0.7, 0]);
      break;
    }
    case 'book': {
      // Stacked hardcover collector books + pages + bookmark ribbon
      add(buildBox(1.18, 0.24, 1.48), [0, -0.44, 0], [0, 0.12, 0], [1,1,1], 'primary', 38, [0, -0.35, 0]);
      add(buildBox(1.10, 0.18, 1.40), [0.03, -0.44, 0], [0, 0.12, 0], [1,1,1], 'light', 20, [0.1, -0.35, 0]);
      add(buildBox(1.06, 0.22, 1.36), [0.04, -0.18, -0.02], [0, -0.18, 0], [1,1,1], 'accent', 44, [0, 0.08, 0]);
      add(buildBox(0.98, 0.16, 1.28), [0.07, -0.18, -0.02], [0, -0.18, 0], [1,1,1], 'light', 20, [0.1, 0.08, 0]);
      add(buildBox(0.94, 0.18, 1.24), [-0.02, 0.06, 0.02], [0, 0.06, 0], [1,1,1], 'dark', 46, [0, 0.42, 0]);
      add(buildBox(0.46, 0.025, 0.56), [-0.02, 0.16, 0.02], [0, 0.06, 0], [1,1,1], 'metal', 100, [0, 0.65, 0]);
      break;
    }
    case 'perfume': {
      // Crystal flacon + primary essence core + gold atomizer collar + luxury cap
      add(buildBox(0.84, 0.96, 0.48), [0, -0.22, 0], [0,0,0], [1,1,1], 'light', 96, [0, -0.15, 0]);
      add(buildBox(0.66, 0.76, 0.34), [0, -0.24, 0], [0,0,0], [1,1,1], 'primary', 88, [0, -0.15, 0]);
      add(buildBox(0.46, 0.34, 0.50), [0, -0.22, 0], [0,0,0], [1,1,1], 'metal', 105, [0, -0.1, 0.38]);
      add(buildCylinder(0.15, 0.17, 0.16, 22), [0, 0.34, 0], [0,0,0], [1,1,1], 'metal', 110, [0, 0.35, 0]);
      add(buildBox(0.40, 0.36, 0.40), [0, 0.58, 0], [0, 0.25, 0], [1,1,1], 'dark', 75, [0, 0.75, 0]);
      add(buildBox(0.28, 0.06, 0.28), [0, 0.76, 0], [0, 0.25, 0], [1,1,1], 'glow', 110, [0, 0.92, 0]);
      break;
    }
    case 'medicine': {
      // Sculpted Pharmacy Bottle (Lathe) + Label + Child-Safe Cap + Metallic Blister Strip
      add(buildLathe([[0, -0.54], [0.34, -0.54], [0.37, -0.48], [0.37, 0.24], [0.32, 0.34], [0.22, 0.38], [0.22, 0.48], [0, 0.48]], 32), [-0.28, -0.24, 0], [0,0,0], [1,1,1], 'amber', 95, [-0.45, -0.1, 0]);
      add(buildCylinder(0.376, 0.376, 0.46, 32), [-0.28, -0.34, 0], [0,0,0], [1,1,1], 'light', 55, [-0.45, -0.1, 0.2]);
      add(buildBox(0.36, 0.10, 0.04), [-0.28, -0.30, 0.36], [0,0,0], [1,1,1], 'primary', 60, [-0.45, -0.1, 0.4]);
      add(buildBox(0.10, 0.32, 0.04), [-0.28, -0.30, 0.36], [0,0,0], [1,1,1], 'primary', 60, [-0.45, -0.1, 0.4]);
      add(buildLathe([[0, 0], [0.29, 0], [0.29, 0.22], [0.26, 0.25], [0, 0.25]], 28), [-0.28, 0.23, 0], [0,0,0], [1,1,1], 'accent', 75, [-0.45, 0.65, 0]);
      // Foil Blister Tablet Pack beside bottle
      add(buildRoundedBox(0.68, 0.96, 0.06, 0.025, 2), [0.42, -0.30, 0.08], [0, -0.25, -0.06], [1,1,1], 'metal', 105, [0.58, 0, 0.25]);
      for (const py of [-0.54, -0.30, -0.06]) {
        for (const px of [0.28, 0.54]) {
          add(buildSphere(0.075, 16, 12), [px, py, 0.13], [0,0,0], [1.15, 0.72, 0.72], 'primary', 90, [0.68, py * 0.6, 0.48]);
        }
      }
      break;
    }
    case 'syrup': {
      // Clinical Amber Cough Syrup Bottle + Tamper Neck + Translucent Dosing Cup
      add(buildLathe([[0, -0.70], [0.40, -0.70], [0.43, -0.62], [0.43, 0.18], [0.36, 0.34], [0.16, 0.48], [0.16, 0.64], [0, 0.64]], 36), [-0.22, -0.18, 0], [0,0,0], [1,1,1], 'amber', 105, [-0.35, -0.1, 0]);
      add(buildCylinder(0.436, 0.436, 0.52, 36), [-0.22, -0.36, 0], [0,0,0], [1,1,1], 'light', 60, [-0.35, -0.1, 0.2]);
      add(buildCylinder(0.439, 0.439, 0.14, 36), [-0.22, -0.24, 0], [0,0,0], [1,1,1], 'primary', 70, [-0.35, -0.1, 0.28]);
      add(buildLathe([[0, 0], [0.20, 0], [0.20, 0.20], [0.17, 0.23], [0, 0.23]], 28), [-0.22, 0.44, 0], [0,0,0], [1,1,1], 'metal', 105, [-0.35, 0.75, 0]);
      // Measuring Dosing Cup beside bottle
      add(buildLathe([[0, 0], [0.18, 0], [0.24, 0.36], [0.22, 0.36], [0.16, 0.04], [0, 0.04]], 28), [0.54, -0.88, 0.12], [0,0,0], [1,1,1], 'glass', 115, [0.7, -0.4, 0.2]);
      break;
    }
    case 'firstaid': {
      // Bevelled Medical First-Aid Case + Latches + Handle + Raised 3D Cross + Digital Thermometer
      add(buildRoundedBox(1.36, 0.94, 0.52, 0.07, 3), [0, -0.18, 0], [0,0,0], [1,1,1], 'light', 68, [0, -0.1, 0]);
      add(buildRoundedBox(1.38, 0.12, 0.54, 0.03, 2), [0, 0.18, 0], [0,0,0], [1,1,1], 'metal', 100, [0, 0.25, 0]);
      add(buildTorus(0.24, 0.045, 24, 12, Math.PI), [0, 0.34, 0], [0,0,0], [1,1,1], 'rubber', 45, [0, 0.65, 0]);
      add(buildRoundedBox(0.46, 0.15, 0.07, 0.02, 2), [0, -0.18, 0.27], [0,0,0], [1,1,1], 'accent', 85, [0, -0.1, 0.55]);
      add(buildRoundedBox(0.15, 0.46, 0.07, 0.02, 2), [0, -0.18, 0.27], [0,0,0], [1,1,1], 'accent', 85, [0, -0.1, 0.55]);
      add(buildRoundedBox(0.12, 0.88, 0.08, 0.03, 2), [0.84, -0.22, 0.08], [0, 0, -0.12], [1,1,1], 'primary', 75, [1.05, 0, 0.2]);
      add(buildRoundedBox(0.08, 0.22, 0.09, 0.015, 2), [0.85, -0.05, 0.09], [0, 0, -0.12], [1,1,1], 'screen', 115, [1.05, 0.1, 0.35]);
      break;
    }
    case 'stethoscope': {
      // Brushed Stainless Chestpiece Bell + Acoustic Rubber Tubing + Binaural Earpieces
      add(buildLathe([[0, -0.08], [0.28, -0.08], [0.30, 0], [0.18, 0.08], [0.10, 0.18], [0, 0.18]], 32), [0.22, -0.68, 0.22], [0.25, 0, 0], [1,1,1], 'metal', 115, [0.35, -0.65, 0.45]);
      add(buildTorus(0.56, 0.048, 32, 12, Math.PI * 1.15), [-0.08, -0.12, 0], [0, 0.2, 2.3], [1,1,1], 'rubber', 32, [-0.35, -0.1, 0]);
      add(buildTorus(0.46, 0.042, 28, 12, Math.PI), [0, 0.32, 0], [0, 0, Math.PI], [1,1,1], 'primary', 72, [0, 0.55, 0]);
      for (const side of [-1, 1]) {
        add(buildCylinder(0.03, 0.03, 0.56, 16), [side * 0.40, 0.58, 0], [0, 0, side * 0.22], [1,1,1], 'metal', 110, [side * 0.5, 0.7, 0]);
        add(buildSphere(0.072, 14, 12), [side * 0.32, 0.86, 0], [0,0,0], [1, 1.15, 1], 'light', 40, [side * 0.4, 0.95, 0]);
      }
      break;
    }
    case 'oximeter': {
      // Hinged Fingertip Pulse Oximeter + OLED SpO2 Display + Sensor Cushion
      add(buildRoundedBox(0.92, 0.26, 0.58, 0.08, 3), [0, -0.22, 0], [0,0,0], [1,1,1], 'light', 70, [0, -0.45, 0]);
      add(buildRoundedBox(0.94, 0.24, 0.58, 0.08, 3), [0, 0.08, 0], [0.06, 0, 0], [1,1,1], 'primary', 80, [0, 0.35, 0]);
      add(buildRoundedBox(0.68, 0.03, 0.40, 0.015, 2), [-0.04, 0.20, 0], [0.06, 0, 0], [1,1,1], 'screen', 120, [0, 0.55, 0]);
      add(buildRoundedBox(0.24, 0.02, 0.14, 0.008, 2), [-0.14, 0.215, -0.06], [0.06, 0, 0], [1,1,1], 'glow', 110, [-0.1, 0.65, 0]);
      add(buildRoundedBox(0.18, 0.02, 0.14, 0.008, 2), [0.12, 0.215, 0.08], [0.06, 0, 0], [1,1,1], 'accent', 100, [0.1, 0.65, 0]);
      add(buildCylinder(0.08, 0.08, 0.04, 20), [0.34, 0.20, 0], [0.06, 0, 0], [1,1,1], 'metal', 105, [0.45, 0.5, 0]);
      break;
    }
    case 'thermometer': {
      // Infrared Non-Contact Digital Thermometer Gun
      add(buildRoundedBox(0.32, 0.92, 0.34, 0.08, 3), [0, -0.36, -0.14], [0.24, 0, 0], [1,1,1], 'light', 68, [0, -0.45, -0.2]);
      add(buildRoundedBox(0.36, 0.40, 1.12, 0.10, 3), [0, 0.18, 0.14], [0,0,0], [1,1,1], 'primary', 78, [0, 0.35, 0.1]);
      add(buildLathe([[0, 0], [0.14, 0], [0.16, 0.16], [0.11, 0.22], [0, 0.22]], 24), [0, 0.18, 0.72], [Math.PI / 2, 0, 0], [1,1,1], 'metal', 110, [0, 0.35, 0.85]);
      add(buildCylinder(0.09, 0.09, 0.03, 20), [0, 0.18, 0.84], [Math.PI / 2, 0, 0], [1,1,1], 'glass', 120, [0, 0.35, 0.98]);
      add(buildRoundedBox(0.24, 0.22, 0.04, 0.02, 2), [0, 0.20, -0.42], [0,0,0], [1,1,1], 'screen', 120, [0, 0.4, -0.55]);
      add(buildRoundedBox(0.14, 0.18, 0.12, 0.03, 2), [0, -0.06, 0.06], [0.24, 0, 0], [1,1,1], 'accent', 70, [0, -0.05, 0.25]);
      break;
    }
    case 'inhaler': {
      // Pressurized Asthma Inhaler / Nasal Spray
      add(buildRoundedBox(0.42, 1.06, 0.38, 0.09, 3), [0, -0.14, -0.08], [0,0,0], [1,1,1], 'primary', 74, [0, -0.2, -0.1]);
      add(buildRoundedBox(0.38, 0.34, 0.56, 0.08, 3), [0, -0.50, 0.22], [0,0,0], [1,1,1], 'light', 70, [0, -0.45, 0.4]);
      add(buildRoundedBox(0.40, 0.36, 0.22, 0.06, 2), [0, -0.50, 0.50], [0,0,0], [1,1,1], 'accent', 75, [0, -0.45, 0.78]);
      add(buildLathe([[0, 0], [0.16, 0], [0.16, 0.66], [0.13, 0.72], [0, 0.72]], 28), [0, 0.26, -0.08], [0,0,0], [1,1,1], 'metal', 112, [0, 0.65, -0.1]);
      break;
    }
    case 'keyboard': {
      // Anodized Aluminum Mechanical RGB Keyboard + Volume Knob + Keycap Clusters
      add(buildRoundedBox(1.92, 0.12, 0.86, 0.04, 3), [0, -0.34, 0.06], [0.14, 0, 0], [1,1,1], 'metal', 96, [0, -0.4, 0]);
      add(buildRoundedBox(1.90, 0.04, 0.84, 0.02, 2), [0, -0.39, 0.06], [0.14, 0, 0], [1,1,1], 'glow', 110, [0, -0.55, 0]);
      add(buildRoundedBox(1.78, 0.05, 0.72, 0.02, 2), [0, -0.27, 0.05], [0.14, 0, 0], [1,1,1], 'dark', 35, [0, -0.1, 0]);
      for (const r of [-0.22, -0.06, 0.10, 0.26]) {
        add(buildRoundedBox(1.66, 0.06, 0.11, 0.015, 2), [0, -0.23 - r * 0.14, 0.05 + r], [0.14, 0, 0], [1,1,1], r === 0.26 ? 'primary' : 'light', 50, [0, 0.15, r * 0.5]);
      }
      add(buildCylinder(0.065, 0.065, 0.08, 22), [0.80, -0.22, -0.22], [0.14, 0, 0], [1,1,1], 'accent', 100, [0.95, 0.2, -0.25]);
      break;
    }
    case 'mouse': {
      // Sculpted Ergonomic Pro Wireless Mouse + Metal Scroll Wheel
      add(buildRoundedBox(0.74, 0.34, 1.24, 0.16, 4), [0, -0.26, 0], [0,0,0], [1,1,1], 'primary', 82, [0, 0, 0]);
      add(buildRoundedBox(0.68, 0.12, 1.18, 0.06, 3), [0, -0.40, 0], [0,0,0], [1,1,1], 'dark', 35, [0, -0.35, 0]);
      add(buildCylinder(0.08, 0.08, 0.10, 22), [0, -0.08, 0.32], [0, 0, Math.PI / 2], [1,1,1], 'metal', 110, [0, 0.35, 0.45]);
      add(buildRoundedBox(0.05, 0.06, 0.32, 0.02, 2), [-0.36, -0.24, 0.12], [0,0,0], [1,1,1], 'accent', 80, [-0.55, 0, 0.1]);
      break;
    }
    case 'console': {
      // Sleek Dual-Tone Gaming Console Tower + Wireless Gamepad
      add(buildRoundedBox(0.42, 1.56, 0.96, 0.06, 3), [-0.32, -0.14, -0.08], [0, 0.22, 0], [1,1,1], 'light', 75, [-0.45, 0.1, -0.2]);
      add(buildRoundedBox(0.32, 1.48, 0.88, 0.04, 2), [-0.32, -0.14, -0.08], [0, 0.22, 0], [1,1,1], 'dark', 45, [-0.45, 0.1, -0.2]);
      add(buildRoundedBox(0.36, 1.46, 0.04, 0.015, 2), [-0.26, -0.14, 0.36], [0, 0.22, 0], [1,1,1], 'glow', 110, [-0.35, 0.1, 0.2]);
      // Wireless Gamepad beside tower
      add(buildRoundedBox(0.84, 0.22, 0.48, 0.09, 3), [0.44, -0.68, 0.28], [-0.2, -0.25, 0], [1,1,1], 'primary', 72, [0.65, -0.4, 0.45]);
      add(buildCylinder(0.06, 0.06, 0.08, 16), [0.30, -0.56, 0.32], [-0.2, 0, 0], [1,1,1], 'dark', 35, [0.5, -0.1, 0.55]);
      add(buildCylinder(0.06, 0.06, 0.08, 16), [0.58, -0.56, 0.26], [-0.2, 0, 0], [1,1,1], 'accent', 75, [0.8, -0.1, 0.55]);
      break;
    }
    case 'dumbbell': {
      // Chrome Knurled Handle + Hex Rubber Weight Plates
      add(buildCylinder(0.065, 0.065, 1.44, 24), [0, -0.24, 0], [0, 0, Math.PI / 2], [1,1,1], 'metal', 112, [0, 0.2, 0]);
      for (const side of [-1, 1]) {
        add(buildCylinder(0.38, 0.38, 0.18, 6), [side * 0.52, -0.24, 0], [0, 0, Math.PI / 2], [1,1,1], 'rubber', 32, [side * 0.75, 0, 0]);
        add(buildCylinder(0.32, 0.32, 0.16, 6), [side * 0.70, -0.24, 0], [0, 0, Math.PI / 2], [1,1,1], 'primary', 72, [side * 1.0, 0, 0]);
      }
      break;
    }
    case 'coffee': {
      // Brushed Stainless Espresso Machine + Portafilter + Ceramic Cup
      add(buildRoundedBox(0.96, 1.32, 0.92, 0.08, 3), [0, -0.18, -0.06], [0,0,0], [1,1,1], 'metal', 102, [0, 0.1, -0.2]);
      add(buildRoundedBox(0.86, 0.62, 0.74, 0.04, 2), [0, -0.46, 0.04], [0,0,0], [1,1,1], 'dark', 40, [0, -0.2, 0]);
      add(buildRoundedBox(0.90, 0.22, 0.28, 0.04, 2), [0, 0.30, 0.38], [0,0,0], [1,1,1], 'primary', 85, [0, 0.45, 0.4]);
      add(buildCylinder(0.14, 0.14, 0.12, 22), [0, 0.12, 0.36], [0,0,0], [1,1,1], 'metal', 110, [0, 0.25, 0.5]);
      add(buildLathe([[0, 0], [0.16, 0], [0.20, 0.28], [0.18, 0.28], [0.14, 0.04], [0, 0.04]], 24), [0, -0.74, 0.36], [0,0,0], [1,1,1], 'light', 85, [0, -0.4, 0.65]);
      break;
    }
    case 'guitar': {
      // Sculpted Acoustic / Studio Guitar Body + Neck + Soundhole + Headstock
      add(buildCylinder(0.56, 0.56, 0.22, 28), [0, -0.56, 0], [Math.PI / 2, 0, 0], [1.05, 1, 1], 'primary', 82, [0, -0.35, 0]);
      add(buildCylinder(0.42, 0.42, 0.22, 28), [0, -0.06, 0], [Math.PI / 2, 0, 0], [1, 1, 1], 'primary', 82, [0, 0, 0]);
      add(buildCylinder(0.19, 0.19, 0.03, 24), [0, -0.22, 0.12], [Math.PI / 2, 0, 0], [1,1,1], 'dark', 25, [0, -0.1, 0.25]);
      add(buildRoundedBox(0.14, 1.05, 0.08, 0.02, 2), [0, 0.66, 0], [0,0,0], [1,1,1], 'dark', 45, [0, 0.65, 0]);
      add(buildRoundedBox(0.24, 0.32, 0.07, 0.03, 2), [0, 1.24, -0.02], [-0.1, 0, 0], [1,1,1], 'accent', 75, [0, 1.05, 0]);
      break;
    }
    default: {
      // Stylish 3D Holographic Product Cube / Studio Showcase
      add(buildBox(1.12, 1.12, 1.12), [0, 0.04, 0], [0,0,0], [1,1,1], 'primary', 75, [0, 0, 0]);
      add(buildBox(1.18, 0.14, 1.18), [0, 0.42, 0], [0,0,0], [1,1,1], 'accent', 90, [0, 0.55, 0]);
      add(buildTorus(0.84, 0.04, 32, 12), [0, 0.04, 0], [Math.PI / 3, Math.PI / 5, 0], [1,1,1], 'glow', 110, [0, 0.3, 0.4]);
      add(buildCylinder(0.28, 0.28, 1.16, 24), [0, 0.04, 0], [0,0,0], [1,1,1], 'metal', 100, [0, -0.35, 0]);
      break;
    }
  }
  return parts;
}

const VERT_SRC = `
  attribute vec3 aPos;
  attribute vec3 aNormal;
  uniform mat4 uMVP;
  uniform mat4 uModel;
  uniform mat3 uNormalMat;
  varying vec3 vNormal;
  varying vec3 vWorldPos;
  varying vec3 vLocalPos;
  void main() {
    vec4 wp = uModel * vec4(aPos, 1.0);
    vWorldPos = wp.xyz;
    vLocalPos = aPos;
    vNormal = normalize(uNormalMat * aNormal);
    gl_Position = uMVP * vec4(aPos, 1.0);
  }
`;

const FRAG_SRC = `
  precision mediump float;
  varying vec3 vNormal;
  varying vec3 vWorldPos;
  varying vec3 vLocalPos;
  uniform vec3 uColor;
  uniform vec3 uGlow;
  uniform float uShininess;
  uniform float uMetalness;
  uniform float uRoughness;
  uniform vec3 uCameraPos;

  vec3 studioEnv(vec3 R, float rough) {
    float up = clamp(R.y * 0.5 + 0.5, 0.0, 1.0);
    vec3 sky = mix(vec3(0.08, 0.10, 0.15), vec3(0.76, 0.85, 0.98), pow(up, 1.4));
    float softbox1 = smoothstep(0.68, 0.92, dot(R, normalize(vec3(0.55, 0.72, 0.42))));
    float softbox2 = smoothstep(0.72, 0.94, dot(R, normalize(vec3(-0.65, 0.45, -0.35))));
    float horizon = exp(-abs(R.y) * 5.0) * 0.32;
    vec3 env = sky + vec3(1.15, 1.12, 1.06) * softbox1 * (1.0 - rough * 0.65)
                   + vec3(0.65, 0.82, 1.05) * softbox2 * (1.0 - rough * 0.6)
                   + vec3(0.45, 0.55, 0.72) * horizon;
    return mix(env, vec3(dot(env, vec3(0.299, 0.587, 0.114))), rough * 0.45);
  }

  float D_GGX(float NoH, float a) {
    float a2 = a * a;
    float d = (NoH * NoH) * (a2 - 1.0) + 1.0;
    return a2 / max(3.14159 * d * d, 0.001);
  }

  vec3 aces(vec3 x) {
    return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
  }

  void main() {
    vec3 N = normalize(vNormal);
    vec3 V = normalize(uCameraPos - vWorldPos);
    vec3 R = reflect(-V, N);
    float NoV = max(dot(N, V), 0.001);

    vec3 L1 = normalize(vec3(2.8, 4.6, 3.8));
    vec3 L2 = normalize(vec3(-3.6, 1.8, -2.2));
    vec3 L3 = normalize(vec3(0.1, -2.8, 1.6));
    float diff1 = max(dot(N, L1), 0.0);
    float diff2 = max(dot(N, L2), 0.0) * 0.38;
    float bounce = max(dot(N, L3), 0.0) * 0.14;
    float hemi = N.y * 0.5 + 0.5;
    vec3 hemiAmb = mix(vec3(0.05, 0.06, 0.08), vec3(0.24, 0.28, 0.36), hemi);

    float micro = (sin(vLocalPos.x * 140.0) * cos(vLocalPos.z * 140.0)) * 0.035 * uRoughness;
    float effRough = clamp(uRoughness + micro, 0.04, 0.96);
    float a = effRough * effRough;

    vec3 F0 = mix(vec3(0.04), uColor, uMetalness);
    vec3 F = F0 + (1.0 - F0) * pow(1.0 - NoV, 5.0);

    vec3 H1 = normalize(L1 + V);
    vec3 H2 = normalize(L2 + V);
    float spec1 = D_GGX(max(dot(N, H1), 0.0), a) * 0.35;
    float spec2 = D_GGX(max(dot(N, H2), 0.0), max(a, 0.08)) * 0.14;

    vec3 baseDiff = uColor * (1.0 - uMetalness);
    vec3 envRef = studioEnv(R, effRough) * F * mix(0.65, 1.15, uMetalness);

    vec3 lit = baseDiff * (hemiAmb + diff1 * vec3(1.12, 1.08, 1.02) + diff2 * vec3(0.72, 0.84, 1.0) + bounce)
             + (F * spec1 + F * spec2)
             + envRef
             + uGlow;
    lit = pow(aces(lit * 1.08), vec3(1.0 / 2.2));
    gl_FragColor = vec4(lit, 1.0);
  }
`;

function compileShader(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

export function mount3DViewer(container, options = {}) {
  const {
    modelType = 'box',
    primaryColor = '#2874f0',
    autoRotate: initialAuto = true,
    initialPitch = 0.26,
    initialYaw = -0.55,
    initialZoom = 4.2,
    hidePedestal: initialHidePedestal = false,
  } = options;

  container.innerHTML = '';
  const canvas = document.createElement('canvas');
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.display = 'block';
  canvas.style.cursor = 'grab';
  canvas.style.touchAction = 'none';
  container.appendChild(canvas);

  const gl = canvas.getContext('webgl', { antialias: true, alpha: true, preserveDrawingBuffer: true });
  let primaryRgb = hexToRgb(primaryColor);
  let yaw = initialYaw;
  let pitch = initialPitch;
  let targetYaw = initialYaw;
  let targetPitch = initialPitch;
  let zoom = initialZoom;
  let targetZoom = initialZoom;
  let autoRotate = initialAuto;
  let wireframe = false;
  let exploded = false;
  let explodeMix = 0;
  let hidePedestal = Boolean(initialHidePedestal);
  let offsetX = 0;
  let offsetY = -0.05;
  let destroyed = false;
  let rafId = 0;
  let dragging = false;
  let lastX = 0, lastY = 0;
  let pinchDist = 0;

  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(container.clientWidth * dpr));
    const h = Math.max(1, Math.floor(container.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  };

  // Drag, pinch-to-zoom & wheel controls
  const touchDistance = (t1, t2) => Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
  const onDown = (e) => {
    if (e.touches && e.touches.length === 2) {
      pinchDist = touchDistance(e.touches[0], e.touches[1]);
      dragging = false;
      return;
    }
    dragging = true;
    canvas.style.cursor = 'grabbing';
    const pt = e.touches ? e.touches[0] : e;
    lastX = pt.clientX;
    lastY = pt.clientY;
  };
  const onMove = (e) => {
    if (e.touches && e.touches.length === 2) {
      const dist = touchDistance(e.touches[0], e.touches[1]);
      if (pinchDist > 0) targetZoom = Math.max(2.3, Math.min(6.8, targetZoom - (dist - pinchDist) * 0.012));
      pinchDist = dist;
      return;
    }
    if (!dragging) return;
    const pt = e.touches ? e.touches[0] : e;
    const dx = pt.clientX - lastX;
    const dy = pt.clientY - lastY;
    lastX = pt.clientX;
    lastY = pt.clientY;
    targetYaw += dx * 0.012;
    targetPitch = Math.max(-1.15, Math.min(1.15, targetPitch + dy * 0.01));
  };
  const onUp = () => {
    dragging = false;
    pinchDist = 0;
    canvas.style.cursor = 'grab';
  };
  const onWheel = (e) => {
    e.preventDefault();
    targetZoom = Math.max(2.3, Math.min(6.8, targetZoom + e.deltaY * 0.003));
  };

  canvas.addEventListener('mousedown', onDown);
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  canvas.addEventListener('touchstart', onDown, { passive: true });
  window.addEventListener('touchmove', onMove, { passive: true });
  window.addEventListener('touchend', onUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });

  const parts = getModelParts(modelType);

  // Fallback 2D canvas projection if WebGL isn't available
  if (!gl) {
    const ctx = canvas.getContext('2d');
    const renderFallback = (now) => {
      if (destroyed) return;
      resize();
      if (autoRotate && !dragging) targetYaw += 0.01;
      yaw += (targetYaw - yaw) * 0.14;
      pitch += (targetPitch - pitch) * 0.14;
      const w = canvas.width, h = canvas.height;
      ctx.clearRect(0, 0, w, h);
      ctx.save();
      ctx.translate(w / 2, h / 2);
      const scale = Math.min(w, h) * 0.22 * (4.2 / zoom);
      ctx.fillStyle = `rgb(${primaryRgb.map(v => Math.round(v * 255)).join(',')})`;
      ctx.beginPath();
      ctx.ellipse(0, Math.sin(now * 0.002) * 8, scale, scale * 0.85, yaw, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      rafId = requestAnimationFrame(renderFallback);
    };
    rafId = requestAnimationFrame(renderFallback);
    return {
      setColor(hex) { primaryRgb = hexToRgb(hex); },
      setAutoRotate(v) { autoRotate = Boolean(v); },
      setWireframe(v) { wireframe = Boolean(v); },
      setExploded(v) { exploded = Boolean(v); },
      zoomIn() { targetZoom = Math.max(2.3, targetZoom - 0.55); },
      zoomOut() { targetZoom = Math.min(6.8, targetZoom + 0.55); },
      resetView() { targetYaw = initialYaw; targetPitch = initialPitch; targetZoom = initialZoom; exploded = false; },
      destroy() { destroyed = true; cancelAnimationFrame(rafId); },
    };
  }

  const prog = gl.createProgram();
  gl.attachShader(prog, compileShader(gl, gl.VERTEX_SHADER, VERT_SRC));
  gl.attachShader(prog, compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC));
  gl.linkProgram(prog);
  gl.useProgram(prog);

  const locPos = gl.getAttribLocation(prog, 'aPos');
  const locNorm = gl.getAttribLocation(prog, 'aNormal');
  const uMVP = gl.getUniformLocation(prog, 'uMVP');
  const uModel = gl.getUniformLocation(prog, 'uModel');
  const uNormalMat = gl.getUniformLocation(prog, 'uNormalMat');
  const uColor = gl.getUniformLocation(prog, 'uColor');
  const uGlow = gl.getUniformLocation(prog, 'uGlow');
  const uShininess = gl.getUniformLocation(prog, 'uShininess');
  const uMetalness = gl.getUniformLocation(prog, 'uMetalness');
  const uRoughness = gl.getUniformLocation(prog, 'uRoughness');
  const uCameraPos = gl.getUniformLocation(prog, 'uCameraPos');

  const gpuParts = parts.map(part => {
    const vboPos = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vboPos);
    gl.bufferData(gl.ARRAY_BUFFER, part.geom.positions, gl.STATIC_DRAW);

    const vboNorm = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vboNorm);
    gl.bufferData(gl.ARRAY_BUFFER, part.geom.normals, gl.STATIC_DRAW);

    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, part.geom.indices, gl.STATIC_DRAW);

    return { ...part, vboPos, vboNorm, ibo, count: part.geom.indices.length };
  });

  const paletteFor = (type) => {
    switch (type) {
      case 'primary': return { color: primaryRgb, glow: [0, 0, 0], metal: 0.22, rough: 0.28 };
      case 'dark': return { color: [0.06, 0.08, 0.12], glow: [0, 0, 0], metal: 0.20, rough: 0.44 };
      case 'rubber': return { color: [0.05, 0.06, 0.08], glow: [0, 0, 0], metal: 0.02, rough: 0.78 };
      case 'metal': return { color: [0.80, 0.84, 0.90], glow: [0, 0, 0], metal: 0.95, rough: 0.14 };
      case 'light': return { color: [0.88, 0.91, 0.95], glow: [0, 0, 0], metal: 0.08, rough: 0.28 };
      case 'glass': return { color: [0.74, 0.88, 0.98], glow: [0.02, 0.04, 0.06], metal: 0.35, rough: 0.05 };
      case 'amber': return { color: [0.52, 0.19, 0.04], glow: [0.01, 0.005, 0.0], metal: 0.28, rough: 0.08 };
      case 'accent': return { color: [0.78, 0.56, 0.30], glow: [0, 0, 0], metal: 0.88, rough: 0.20 };
      case 'screen': return { color: [0.03, 0.05, 0.10], glow: [0.02, 0.06, 0.14], metal: 0.38, rough: 0.04 };
      case 'glow': return { color: [0.38, 0.74, 1.0], glow: [0.06, 0.14, 0.26], metal: 0.15, rough: 0.18 };
      case 'pedestal': return { color: [0.04, 0.05, 0.08], glow: [0, 0, 0], metal: 0.62, rough: 0.16 };
      default: return { color: primaryRgb, glow: [0, 0, 0], metal: 0.22, rough: 0.28 };
    }
  };

  gl.enable(gl.DEPTH_TEST);
  gl.clearColor(0, 0, 0, 0);

  const render = (now) => {
    if (destroyed) return;
    resize();
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    if (autoRotate && !dragging) targetYaw += 0.0085;
    yaw += (targetYaw - yaw) * 0.14;
    pitch += (targetPitch - pitch) * 0.14;
    zoom += (targetZoom - zoom) * 0.16;
    explodeMix += ((exploded ? 1 : 0) - explodeMix) * 0.12;

    const floatY = Math.sin(now * 0.0022) * 0.045;
    const aspect = canvas.width / Math.max(1, canvas.height);
    const proj = mat4Perspective(0.66, aspect, 0.1, 40.0);
    const view = mat4Transform(offsetX, offsetY, -zoom, pitch, yaw, 0, 1, 1, 1);
    const camPos = [0, 0.2, zoom];

    gl.uniform3fv(uCameraPos, camPos);

    for (const part of gpuParts) {
      if (hidePedestal && part.colorType === 'pedestal') continue;
      const ex = part.explode[0] * explodeMix;
      const ey = part.explode[1] * explodeMix + (part.colorType === 'pedestal' ? 0 : floatY);
      const ez = part.explode[2] * explodeMix;
      const model = mat4Transform(
        part.pos[0] + ex, part.pos[1] + ey, part.pos[2] + ez,
        part.rot[0], part.rot[1], part.rot[2],
        part.scale[0], part.scale[1], part.scale[2]
      );
      const mv = mat4Mul(view, model);
      const mvp = mat4Mul(proj, mv);
      const normMat = mat3NormalFromMat4(model);
      const pal = paletteFor(part.colorType);

      gl.uniformMatrix4fv(uMVP, false, mvp);
      gl.uniformMatrix4fv(uModel, false, model);
      gl.uniformMatrix3fv(uNormalMat, false, normMat);
      gl.uniform3fv(uColor, pal.color);
      gl.uniform3fv(uGlow, pal.glow);
      gl.uniform1f(uShininess, part.shininess);
      gl.uniform1f(uMetalness, pal.metal);
      gl.uniform1f(uRoughness, pal.rough);

      gl.bindBuffer(gl.ARRAY_BUFFER, part.vboPos);
      gl.enableVertexAttribArray(locPos);
      gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, part.vboNorm);
      gl.enableVertexAttribArray(locNorm);
      gl.vertexAttribPointer(locNorm, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, part.ibo);
      gl.drawElements(wireframe ? gl.LINES : gl.TRIANGLES, part.count, gl.UNSIGNED_SHORT, 0);
    }
    rafId = requestAnimationFrame(render);
  };

  rafId = requestAnimationFrame(render);

  return {
    setColor(hex) { primaryRgb = hexToRgb(hex); },
    setAutoRotate(v) { autoRotate = Boolean(v); },
    setWireframe(v) { wireframe = Boolean(v); },
    setExploded(v) { exploded = Boolean(v); },
    setHidePedestal(v) { hidePedestal = Boolean(v); },
    setOffset(x, y) { offsetX = Number(x) || 0; offsetY = Number(y) || -0.05; },
    setZoom(z) { targetZoom = Math.max(2.3, Math.min(6.8, Number(z) || initialZoom)); },
    getCanvas() { return canvas; },
    zoomIn() { targetZoom = Math.max(2.3, targetZoom - 0.55); },
    zoomOut() { targetZoom = Math.min(6.8, targetZoom + 0.55); },
    resetView() { targetYaw = initialYaw; targetPitch = initialPitch; targetZoom = initialZoom; offsetX = 0; offsetY = -0.05; exploded = false; wireframe = false; },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(rafId);
      canvas.removeEventListener('mousedown', onDown);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      canvas.removeEventListener('touchstart', onDown);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onUp);
      canvas.removeEventListener('wheel', onWheel);
      for (const part of gpuParts) {
        gl.deleteBuffer(part.vboPos);
        gl.deleteBuffer(part.vboNorm);
        gl.deleteBuffer(part.ibo);
      }
      gl.deleteProgram(prog);
      const loseCtx = gl.getExtension('WEBGL_lose_context');
      if (loseCtx) loseCtx.loseContext();
    },
  };
}
