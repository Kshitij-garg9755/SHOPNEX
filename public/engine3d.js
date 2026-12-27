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
    ],
  },
  {
    label: 'Medical & Pharmacy',
    items: [
      { id: 'medicine', label: '💊 Medicine / Tablets & Syrup' },
      { id: 'firstaid', label: '🩺 First-Aid & Medical Kit' },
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

  // Studio pedestal ring under every product
  add(buildCylinder(1.22, 1.28, 0.06, 36), [0, -1.16, 0], [0,0,0], [1,1,1], 'pedestal', 20, [0, -0.5, 0]);
  add(buildTorus(1.18, 0.018, 40, 10), [0, -1.12, 0], [Math.PI / 2, 0, 0], [1,1,1], 'glow', 90, [0, -0.5, 0]);

  switch (modelType) {
    case 'headphones': {
      // Headband arch
      add(buildTorus(0.72, 0.085, 28, 14, Math.PI * 1.06), [0, 0.22, 0], [0, 0, -0.09], [1,1,1], 'primary', 64, [0, 0.75, 0]);
      add(buildTorus(0.65, 0.06, 24, 12, Math.PI * 0.7), [0, 0.22, 0], [0, 0, 0.48], [1,1,1], 'dark', 16, [0, 0.55, 0]);
      // Metallic yokes
      add(buildCylinder(0.038, 0.038, 0.46, 16), [-0.71, 0.02, 0], [0, 0, 0.12], [1,1,1], 'metal', 96, [-0.5, 0.2, 0]);
      add(buildCylinder(0.038, 0.038, 0.46, 16), [0.71, 0.02, 0], [0, 0, -0.12], [1,1,1], 'metal', 96, [0.5, 0.2, 0]);
      // Left & Right Earcups + Cushions + Glowing LED rings
      for (const side of [-1, 1]) {
        add(buildCylinder(0.36, 0.34, 0.16, 28), [side * 0.72, -0.34, 0], [0, 0, side * Math.PI / 2], [1,1,1], 'primary', 68, [side * 0.8, -0.1, 0]);
        add(buildCylinder(0.34, 0.34, 0.14, 28), [side * 0.58, -0.34, 0], [0, 0, side * Math.PI / 2], [1,1,1], 'dark', 12, [side * 0.55, -0.1, 0]);
        add(buildTorus(0.27, 0.022, 28, 10), [side * 0.81, -0.34, 0], [0, Math.PI / 2, 0], [1,1,1], 'glow', 110, [side * 1.0, -0.1, 0]);
        add(buildCylinder(0.18, 0.18, 0.04, 24), [side * 0.81, -0.34, 0], [0, 0, side * Math.PI / 2], [1,1,1], 'metal', 100, [side * 1.1, -0.1, 0]);
      }
      break;
    }
    case 'phone': {
      // Titanium Frame
      add(buildBox(0.92, 1.82, 0.11), [0, 0.02, 0], [0,0,0], [1,1,1], 'metal', 95, [0, 0, -0.25]);
      // Back colored glass
      add(buildBox(0.86, 1.76, 0.04), [0, 0.02, -0.05], [0,0,0], [1,1,1], 'primary', 80, [0, 0, -0.65]);
      // Glowing OLED Screen
      add(buildBox(0.84, 1.72, 0.03), [0, 0.02, 0.05], [0,0,0], [1,1,1], 'screen', 120, [0, 0, 0.55]);
      // Dynamic Island / Notch
      add(buildBox(0.26, 0.055, 0.02), [0, 0.78, 0.068], [0,0,0], [1,1,1], 'dark', 30, [0, 0.15, 0.7]);
      // Screen UI Accent Cards
      add(buildBox(0.68, 0.42, 0.015), [0, 0.34, 0.068], [0,0,0], [1,1,1], 'glow', 100, [0, 0.1, 0.8]);
      add(buildBox(0.32, 0.42, 0.015), [-0.18, -0.18, 0.068], [0,0,0], [1,1,1], 'accent', 80, [-0.15, 0, 0.8]);
      add(buildBox(0.32, 0.42, 0.015), [0.18, -0.18, 0.068], [0,0,0], [1,1,1], 'light', 60, [0.15, 0, 0.8]);
      // Triple Camera Module on back
      add(buildBox(0.38, 0.42, 0.05), [-0.21, 0.62, -0.08], [0,0,0], [1,1,1], 'dark', 60, [-0.2, 0.2, -0.95]);
      for (const [cx, cy] of [[-0.29, 0.72], [-0.29, 0.52], [-0.12, 0.62]]) {
        add(buildCylinder(0.075, 0.075, 0.05, 18), [cx, cy, -0.11], [Math.PI / 2, 0, 0], [1,1,1], 'metal', 110, [-0.2, 0.2, -1.15]);
        add(buildCylinder(0.048, 0.048, 0.055, 16), [cx, cy, -0.118], [Math.PI / 2, 0, 0], [1,1,1], 'glow', 120, [-0.2, 0.2, -1.2]);
      }
      break;
    }
    case 'laptop': {
      // Base Chassis
      add(buildBox(1.85, 0.09, 1.24), [0, -0.46, 0.14], [0,0,0], [1,1,1], 'primary', 82, [0, -0.3, 0.2]);
      // Keyboard deck & trackpad
      add(buildBox(1.56, 0.02, 0.56), [0, -0.405, -0.04], [0,0,0], [1,1,1], 'dark', 24, [0, -0.1, 0.2]);
      add(buildBox(0.62, 0.015, 0.36), [0, -0.406, 0.48], [0,0,0], [1,1,1], 'metal', 70, [0, -0.1, 0.45]);
      // Lid & Glowing Display
      add(buildBox(1.85, 1.18, 0.06), [0, 0.11, -0.58], [-0.22, 0, 0], [1,1,1], 'primary', 85, [0, 0.45, -0.45]);
      add(buildBox(1.74, 1.06, 0.02), [0, 0.11, -0.55], [-0.22, 0, 0], [1,1,1], 'screen', 120, [0, 0.45, -0.2]);
      add(buildBox(0.75, 0.42, 0.015), [-0.36, 0.16, -0.535], [-0.22, 0, 0], [1,1,1], 'glow', 100, [-0.2, 0.5, 0]);
      add(buildBox(0.65, 0.42, 0.015), [0.42, 0.16, -0.535], [-0.22, 0, 0], [1,1,1], 'accent', 90, [0.2, 0.5, 0]);
      break;
    }
    case 'watch': {
      // Top & bottom Straps
      add(buildBox(0.46, 0.72, 0.09), [0, 0.74, -0.04], [0.18, 0, 0], [1,1,1], 'dark', 25, [0, 0.75, 0]);
      add(buildBox(0.46, 0.72, 0.09), [0, -0.68, -0.04], [-0.18, 0, 0], [1,1,1], 'dark', 25, [0, -0.6, 0]);
      // Case & Bezel
      add(buildCylinder(0.56, 0.56, 0.22, 32), [0, 0.03, 0], [Math.PI / 2, 0, 0], [1,1,1], 'metal', 105, [0, 0, -0.2]);
      add(buildTorus(0.52, 0.045, 32, 12), [0, 0.03, 0.11], [0,0,0], [1,1,1], 'primary', 90, [0, 0, 0.25]);
      // Dial face & hands
      add(buildCylinder(0.48, 0.48, 0.04, 32), [0, 0.03, 0.11], [Math.PI / 2, 0, 0], [1,1,1], 'screen', 120, [0, 0, 0.4]);
      add(buildBox(0.04, 0.34, 0.03), [0.06, 0.14, 0.14], [0, 0, -0.45], [1,1,1], 'glow', 110, [0, 0, 0.6]);
      add(buildBox(0.03, 0.24, 0.03), [-0.07, 0.09, 0.14], [0, 0, 0.75], [1,1,1], 'accent', 110, [0, 0, 0.65]);
      // Crown button
      add(buildCylinder(0.06, 0.06, 0.13, 16), [0.6, 0.03, 0], [0, 0, Math.PI / 2], [1,1,1], 'accent', 95, [0.55, 0, 0]);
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
      // Mirrorless Camera Body + Grip
      add(buildBox(1.38, 0.86, 0.52), [0, -0.05, -0.1], [0,0,0], [1,1,1], 'dark', 45, [0, 0, -0.35]);
      add(buildBox(0.36, 0.84, 0.62), [0.52, -0.05, 0.02], [0,0,0], [1,1,1], 'primary', 40, [0.45, 0, -0.2]);
      // Top EVF prism + dials
      add(buildBox(0.52, 0.24, 0.46), [0, 0.48, -0.08], [0,0,0], [1,1,1], 'dark', 50, [0, 0.45, -0.2]);
      add(buildCylinder(0.14, 0.14, 0.12, 20), [-0.46, 0.44, -0.08], [0,0,0], [1,1,1], 'metal', 100, [-0.4, 0.55, -0.1]);
      add(buildCylinder(0.09, 0.09, 0.08, 16), [0.48, 0.42, 0.12], [0,0,0], [1,1,1], 'accent', 95, [0.4, 0.55, 0.1]);
      // Telescopic Multi-ring Lens
      add(buildCylinder(0.42, 0.44, 0.52, 32), [-0.08, -0.05, 0.42], [Math.PI / 2, 0, 0], [1,1,1], 'dark', 70, [-0.08, 0, 0.45]);
      add(buildTorus(0.41, 0.03, 32, 12), [-0.08, -0.05, 0.55], [0,0,0], [1,1,1], 'accent', 100, [-0.08, 0, 0.7]);
      add(buildCylinder(0.33, 0.33, 0.06, 28), [-0.08, -0.05, 0.68], [Math.PI / 2, 0, 0], [1,1,1], 'screen', 120, [-0.08, 0, 0.9]);
      break;
    }
    case 'backpack': {
      // Main pack
      add(buildBox(1.12, 1.44, 0.52), [0, 0.02, 0], [0,0,0], [1,1,1], 'primary', 22, [0, 0, 0]);
      add(buildCylinder(0.56, 0.56, 0.52, 24), [0, 0.74, 0], [Math.PI / 2, 0, 0], [1, 0.58, 1], 'primary', 22, [0, 0.45, 0]);
      // Front zip pocket
      add(buildBox(0.88, 0.74, 0.18), [0, -0.26, 0.34], [0,0,0], [1,1,1], 'dark', 26, [0, -0.15, 0.55]);
      add(buildBox(0.76, 0.05, 0.04), [0, 0.02, 0.44], [0,0,0], [1,1,1], 'accent', 90, [0, -0.1, 0.7]);
      // Top handle & shoulder straps
      add(buildTorus(0.18, 0.045, 20, 10, Math.PI), [0, 1.04, -0.05], [0,0,0], [1,1,1], 'metal', 70, [0, 0.75, 0]);
      add(buildBox(0.18, 1.15, 0.1), [-0.34, 0.04, -0.34], [0.1, 0, 0], [1,1,1], 'dark', 18, [-0.35, 0, -0.55]);
      add(buildBox(0.18, 1.15, 0.1), [0.34, 0.04, -0.34], [0.1, 0, 0], [1,1,1], 'dark', 18, [0.35, 0, -0.55]);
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
      // Structured torso + chest stripe + collar + angled sleeves + bottom hem
      add(buildBox(0.92, 1.18, 0.32), [0, -0.08, 0], [0,0,0], [1,1,1], 'primary', 28, [0, 0, 0]);
      add(buildBox(0.94, 0.16, 0.34), [0, 0.14, 0], [0,0,0], [1,1,1], 'accent', 42, [0, 0.08, 0.28]);
      add(buildBox(0.94, 0.08, 0.34), [0, -0.66, 0], [0,0,0], [1,1,1], 'dark', 22, [0, -0.42, 0]);
      add(buildTorus(0.22, 0.055, 24, 10), [0, 0.52, 0], [Math.PI / 2, 0, 0], [1,1,1], 'light', 36, [0, 0.48, 0]);
      add(buildBox(0.46, 0.28, 0.26), [-0.62, 0.28, 0], [0, 0, 0.52], [1,1,1], 'primary', 28, [-0.55, 0.25, 0]);
      add(buildBox(0.46, 0.28, 0.26), [0.62, 0.28, 0], [0, 0, -0.52], [1,1,1], 'primary', 28, [0.55, 0.25, 0]);
      add(buildBox(0.08, 0.29, 0.27), [-0.79, 0.18, 0], [0, 0, 0.52], [1,1,1], 'accent', 45, [-0.78, 0.22, 0]);
      add(buildBox(0.08, 0.29, 0.27), [0.79, 0.18, 0], [0, 0, -0.52], [1,1,1], 'accent', 45, [0.78, 0.22, 0]);
      break;
    }
    case 'hoodie': {
      // Heavy fleece torso + kangaroo pocket + hood + sleeves + drawstrings
      add(buildBox(0.96, 1.16, 0.42), [0, -0.1, 0], [0,0,0], [1,1,1], 'primary', 24, [0, 0, 0]);
      add(buildBox(0.98, 0.12, 0.44), [0, -0.66, 0], [0,0,0], [1,1,1], 'dark', 20, [0, -0.45, 0]);
      add(buildBox(0.58, 0.34, 0.08), [0, -0.34, 0.22], [0,0,0], [1,1,1], 'accent', 32, [0, -0.15, 0.48]);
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
      // Ultra-wide 4K OLED panel + metallic trim + neck stand + weighted base
      add(buildBox(1.94, 1.10, 0.06), [0, 0.24, -0.02], [0,0,0], [1,1,1], 'dark', 45, [0, 0.2, -0.25]);
      add(buildBox(1.84, 1.00, 0.05), [0, 0.24, 0.02], [0,0,0], [1,1,1], 'screen', 120, [0, 0.2, 0.35]);
      add(buildBox(1.96, 0.045, 0.08), [0, -0.31, 0], [0,0,0], [1,1,1], 'metal', 98, [0, -0.15, 0.2]);
      add(buildBox(0.24, 0.42, 0.08), [0, -0.54, -0.05], [0,0,0], [1,1,1], 'metal', 95, [0, -0.4, -0.2]);
      add(buildBox(0.96, 0.05, 0.44), [0, -0.76, 0.02], [0,0,0], [1,1,1], 'primary', 65, [0, -0.62, 0]);
      break;
    }
    case 'tablet': {
      // Edge-to-edge Pro Tablet + magnetic stylus pen
      add(buildBox(1.24, 1.66, 0.06), [0, 0.02, 0], [0,0,0], [1,1,1], 'metal', 95, [0, 0, -0.2]);
      add(buildBox(1.18, 1.60, 0.04), [0, 0.02, -0.03], [0,0,0], [1,1,1], 'primary', 72, [0, 0, -0.5]);
      add(buildBox(1.14, 1.54, 0.04), [0, 0.02, 0.03], [0,0,0], [1,1,1], 'screen', 120, [0, 0, 0.45]);
      add(buildCylinder(0.032, 0.032, 1.08, 16), [0.74, 0.02, 0.03], [0,0,0], [1,1,1], 'light', 88, [0.95, 0.05, 0.2]);
      add(buildCylinder(0.005, 0.032, 0.12, 16), [0.74, 0.62, 0.03], [0,0,0], [1,1,1], 'glow', 110, [0.95, 0.45, 0.2]);
      break;
    }
    case 'earbuds': {
      // Open TWS charging pod + glow LED + twin earbuds
      add(buildBox(0.86, 0.62, 0.44), [0, -0.24, 0], [0,0,0], [1,1,1], 'primary', 80, [0, -0.3, 0]);
      add(buildBox(0.86, 0.24, 0.44), [0, 0.26, -0.24], [-0.75, 0, 0], [1,1,1], 'accent', 78, [0, 0.6, -0.4]);
      add(buildBox(0.76, 0.08, 0.36), [0, 0.08, 0], [0,0,0], [1,1,1], 'dark', 35, [0, 0.02, 0]);
      add(buildBox(0.22, 0.04, 0.04), [0, -0.18, 0.23], [0,0,0], [1,1,1], 'glow', 120, [0, -0.2, 0.45]);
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
      // Pharmacy bottle + child-safe cap + blister tablet strip + medical cross badge
      add(buildCylinder(0.36, 0.36, 0.98, 28), [-0.26, -0.32, 0], [0,0,0], [1,1,1], 'light', 75, [-0.4, -0.1, 0]);
      add(buildBox(0.56, 0.44, 0.06), [-0.26, -0.32, 0.34], [0,0,0], [1,1,1], 'primary', 55, [-0.4, -0.1, 0.35]);
      add(buildCylinder(0.28, 0.28, 0.22, 24), [-0.26, 0.28, 0], [0,0,0], [1,1,1], 'accent', 70, [-0.4, 0.55, 0]);
      // Blister tablet pack leaning beside bottle
      add(buildBox(0.68, 0.96, 0.07), [0.42, -0.30, 0.08], [0, -0.25, -0.06], [1,1,1], 'metal', 98, [0.55, 0, 0.2]);
      for (const py of [-0.52, -0.28, -0.04]) {
        for (const px of [0.28, 0.54]) {
          add(buildSphere(0.08, 12, 10), [px, py, 0.14], [0,0,0], [1, 0.7, 0.7], 'primary', 85, [0.65, py * 0.6, 0.45]);
        }
      }
      break;
    }
    case 'firstaid': {
      // Medical First-Aid Box + top handle + raised 3D Medical Cross + side thermometer
      add(buildBox(1.36, 0.94, 0.52), [0, -0.18, 0], [0,0,0], [1,1,1], 'light', 62, [0, -0.1, 0]);
      add(buildBox(1.38, 0.12, 0.54), [0, 0.18, 0], [0,0,0], [1,1,1], 'metal', 95, [0, 0.25, 0]);
      add(buildTorus(0.24, 0.045, 22, 10, Math.PI), [0, 0.34, 0], [0,0,0], [1,1,1], 'dark', 45, [0, 0.65, 0]);
      // Raised 3D Medical Cross (+) on front
      add(buildBox(0.46, 0.15, 0.07), [0, -0.18, 0.28], [0,0,0], [1,1,1], 'accent', 80, [0, -0.1, 0.55]);
      add(buildBox(0.15, 0.46, 0.07), [0, -0.18, 0.28], [0,0,0], [1,1,1], 'accent', 80, [0, -0.1, 0.55]);
      // Digital thermometer beside kit
      add(buildBox(0.12, 0.88, 0.08), [0.84, -0.22, 0.08], [0, 0, -0.12], [1,1,1], 'primary', 72, [1.05, 0, 0.2]);
      add(buildBox(0.08, 0.22, 0.09), [0.85, -0.05, 0.09], [0, 0, -0.12], [1,1,1], 'screen', 110, [1.05, 0.1, 0.35]);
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
  void main() {
    vec4 wp = uModel * vec4(aPos, 1.0);
    vWorldPos = wp.xyz;
    vNormal = normalize(uNormalMat * aNormal);
    gl_Position = uMVP * vec4(aPos, 1.0);
  }
`;

const FRAG_SRC = `
  precision mediump float;
  varying vec3 vNormal;
  varying vec3 vWorldPos;
  uniform vec3 uColor;
  uniform vec3 uGlow;
  uniform float uShininess;
  uniform vec3 uCameraPos;
  void main() {
    vec3 N = normalize(vNormal);
    vec3 V = normalize(uCameraPos - vWorldPos);
    vec3 L1 = normalize(vec3(2.8, 4.2, 3.6));
    vec3 L2 = normalize(vec3(-3.2, 1.8, -2.5));
    float diff1 = max(dot(N, L1), 0.0);
    float diff2 = max(dot(N, L2), 0.0) * 0.42;
    vec3 H1 = normalize(L1 + V);
    float spec = pow(max(dot(N, H1), 0.0), uShininess) * 0.65;
    float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0) * 0.28;
    vec3 ambient = uColor * 0.36;
    vec3 lit = ambient + uColor * (diff1 * 0.85 + diff2) + vec3(1.0) * spec + vec3(0.55, 0.72, 1.0) * fresnel + uGlow;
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
      case 'primary': return { color: primaryRgb, glow: [0, 0, 0] };
      case 'dark': return { color: [0.13, 0.16, 0.22], glow: [0, 0, 0] };
      case 'metal': return { color: [0.76, 0.80, 0.86], glow: [0.02, 0.03, 0.05] };
      case 'light': return { color: [0.94, 0.96, 0.99], glow: [0.03, 0.03, 0.04] };
      case 'accent': return { color: [0.98, 0.42, 0.14], glow: [0.08, 0.03, 0.0] };
      case 'screen': return { color: [0.07, 0.11, 0.20], glow: [0.05, 0.12, 0.24] };
      case 'glow': return { color: [0.85, 0.98, 0.38], glow: [0.22, 0.34, 0.08] };
      case 'pedestal': return { color: [0.16, 0.21, 0.34], glow: [0.02, 0.04, 0.08] };
      default: return { color: primaryRgb, glow: [0, 0, 0] };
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
