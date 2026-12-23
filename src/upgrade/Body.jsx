// Hình người "Nhóm cơ 7 ngày": bản phẳng (SVG, nam và nữ) và bản 3D (three.js, chỉ tải khi bấm).
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLang, getMuscleNames } from '../main.jsx';
import { PARTS, muscleSets, partId, partName } from './parts.js';
import { splitFigure } from './flatParts.js';
import { useParts } from './Parts.jsx';
import { ExerciseImage, reducedMotion } from './common.jsx';
import { MuscleExercises } from './Home.jsx';

const GREY = '#c3c9d3';
const PICKED = '#14b8a6';
const LEVELS = ['#ffe45c', '#ffb21f', '#ff7a1a', '#ff453a', '#ff2d55'];
const levelColor = (v) => (v <= 0 ? null : LEVELS[v < 0.22 ? 0 : v < 0.45 ? 1 : v < 0.68 ? 2 : v < 0.86 ? 3 : 4]);
const MUSCLES = ['chest', 'upper-back', 'lower-back', 'trapezius', 'deltoids', 'biceps', 'triceps', 'forearm', 'abs', 'obliques', 'gluteal', 'quadriceps', 'hamstring', 'adductors', 'calves', 'tibialis', 'neck'];

// Tên khối cơ trong mô hình 3D -> phần cơ
const MODEL_PARTS = {
  chest: [[/^Clavicular/, 'upper'], [/^Sternocostal/, 'mid'], [/^Abdominal/, 'lower']],
  deltoids: [[/^Clavicular/, 'front'], [/^Acromial/, 'side'], [/^Spinal/, 'rear']],
  trapezius: [[/^Descending/, 'up'], [/^Transverse/, 'mid'], [/^Ascending/, 'low']],
  triceps: [[/^Long/, 'long'], [/^Lateral/, 'lateral'], [/^Medial/, 'medial']],
  gluteal: [[/gluteus maximus/i, 'max'], [/gluteus (medius|minimus)/i, 'med']]
};
const modelPart = (name, slug) => MODEL_PARTS[slug]?.find(([test]) => test.test(name))?.[1] || '';

// Mức tô của một nhóm hoặc một phần cơ. Nhóm không bài nào rõ phần thì tô cả nhóm như nhau.
export function heatValue(data, slug, part) {
  if (part && PARTS[slug]?.some((p) => data.parts[partId(slug, p)])) return data.parts[partId(slug, part)] || 0;
  return data.sets[slug] || 0;
}
const dimmed = (picked, slug, part) => Boolean(picked) && picked !== slug && picked !== `${slug}.${part}`;

export default function BodyFigure({ exercises, gender, settings, userId }) {
  const t = useLang();
  const names = getMuscleNames(settings);
  const female = gender === 'female';
  const [mode, setMode] = useState(() => (!female && localStorage.getItem('gymbody') === '3d' ? '3d' : '2d'));
  const [picked, setPicked] = useState('');
  const [note, setNote] = useState('');
  const [browse, setBrowse] = useState('');
  const { overrides } = useParts();
  const data = useMemo(() => muscleSets(exercises, overrides), [exercises, overrides]);
  const max = Math.max(1, ...Object.values(data.sets));
  // Phần đang chọn mà chưa tập vẫn phải thấy nó nằm đâu
  const colorOf = (slug, part) => levelColor(heatValue(data, slug, part) / max) || (part && picked === `${slug}.${part}` ? PICKED : null);
  const pick = (slug, part) => {
    const id = part && PARTS[slug] ? partId(slug, part) : slug;
    setPicked((old) => (old === id || !MUSCLES.includes(slug) ? '' : id));
  };
  const [muscle, part] = picked.split('.');
  const pickedName = part ? partName(picked, settings) : names[muscle] || muscle;
  const pickedSets = part ? data.parts[picked] : data.sets[muscle];
  const change = (next) => { setNote(''); setMode(next); localStorage.setItem('gymbody', next); };
  const fallback = (message) => { setMode('2d'); setNote(message); };
  const count = (slug) => Math.round(data.sets[slug] || 0);
  const trained = MUSCLES.filter((slug) => data.sets[slug]).sort((a, b) => data.sets[b] - data.sets[a]);

  return (
    <div className="panel body-figure">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-bold">{t('u_body_title')}</h3>
        {!female && (
          <div className="seg w-40">
            <button type="button" aria-pressed={mode === '2d'} onClick={() => change('2d')}>{t('u_body_flat')}</button>
            <button type="button" aria-pressed={mode === '3d'} onClick={() => change('3d')}>3D</button>
          </div>
        )}
      </div>
      {mode === '2d'
        ? <Flat female={female} colorOf={colorOf} picked={picked} onPick={pick} names={names} />
        : <Solid colorOf={colorOf} picked={picked} onPick={pick} data={data} onFail={fallback} />}
      {note && <p className="unote mt-2">{note}</p>}
      <div className="body-scale"><span>{t('u_body_less')}</span>{LEVELS.map((c) => <i key={c} style={{ background: c }} />)}<span>{t('u_body_more')}</span></div>
      <div aria-live="polite" className="mt-2">
        {picked ? (
          <>
            {PARTS[muscle] && (
              <div className="part-chips">
                <button type="button" aria-pressed={!part} onClick={() => setPicked(muscle)}>{t('u_part_all')}</button>
                {PARTS[muscle].map((p) => (
                  <button type="button" key={p} aria-pressed={part === p} onClick={() => setPicked(partId(muscle, p))}>
                    <i style={{ background: colorOf(muscle, p) || GREY }} />{partName(partId(muscle, p), settings)}<b>{Math.round(data.parts[partId(muscle, p)] || 0)}</b>
                  </button>
                ))}
              </div>
            )}
            <b>{pickedName}: {pickedSets ? t('u_body_sets', Math.round(pickedSets)) : t('u_body_none')}</b>
            <div className="ustrip mt-2">
              {(data.names[picked] || []).map((ex) => <div key={ex.id} className="utile"><ExerciseImage exercise={ex} showName /><span>{ex.name}</span></div>)}
            </div>
            <button type="button" className="ulink" onClick={() => setBrowse(picked)}>{t(part ? 'u_part_browse' : 'u_body_exercises')}</button>
          </>
        ) : <p className="text-sm text-slate-600">{t('u_body_tap')}</p>}
      </div>
      <ul className="body-list">
        {trained.map((slug) => (
          <li key={slug}><button type="button" aria-pressed={muscle === slug} onClick={() => pick(slug)}><i style={{ background: colorOf(slug) }} />{names[slug] || slug}<b>{count(slug)}</b></button></li>
        ))}
      </ul>
      {browse && (
        <MuscleExercises muscle={browse.split('.')[0]} part={browse.split('.')[1]} userId={userId} settings={settings}
          title={browse.includes('.') ? partName(browse, settings) : names[browse] || browse} onClose={() => setBrowse('')} />
      )}
      {mode === '3d' && <p className="mt-2 text-[11px] leading-relaxed text-slate-500">{t('u_body_credit')}</p>}
    </div>
  );
}

export function Flat({ female, colorOf, picked = '', onPick = () => {}, names = {}, small = false }) {
  const t = useLang();
  const [figures, setFigures] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => { import('./body2d.json').then((m) => setFigures(m.default)).catch(() => setFailed(true)); }, []);
  const uid = useId().replace(/:/g, '');
  const keys = female ? ['femaleFront', 'femaleBack'] : ['maleFront', 'maleBack'];
  const splits = useMemo(() => figures && keys.map((key) => splitFigure(figures[key], key.endsWith('Back'))), [figures, female]);
  if (failed) return <p className="py-8 text-center text-sm">{t('u_body_failed')}</p>;
  if (!figures) return <p className="py-8 text-center text-sm">{t('loading')}</p>;
  return (
    <div className={`body-flat ${small ? 'small' : ''}`}>
      {keys.map((key, side) => {
        const figure = figures[key];
        return (
          <svg key={key} viewBox={figure.viewBox} role="img" aria-label={t(key.endsWith('Front') ? 'u_body_front' : 'u_body_back')}>
            <path d={figure.sil} fill="#4a5465" />
            {figure.parts.map((shape, i) => {
              const id = `${uid}-${key}-${i}`;
              const { slug } = shape;
              const regions = splits[side][i];
              const whole = !regions || !regions[0].poly;
              const only = whole ? regions?.[0].part || '' : '';
              const fill = (p) => (slug === 'hair' ? '#2f3341' : colorOf(slug, p) || GREY);
              return (
                <g key={id} opacity={whole && dimmed(picked, slug, only) ? 0.5 : 1} onClick={whole ? () => onPick(slug, only) : undefined}>
                  <title>{names[slug] || slug}</title>
                  {shape.g && (
                    <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={shape.g[0]} y1={shape.g[1]} x2={shape.g[2]} y2={shape.g[3]}>
                      <stop stopColor="#1a2130" stopOpacity=".42" /><stop offset=".32" stopColor="#fff" stopOpacity=".16" /><stop offset=".6" stopColor="#1a2130" stopOpacity="0" /><stop offset="1" stopColor="#1a2130" stopOpacity=".42" />
                    </linearGradient>
                  )}
                  <path d={shape.d} fill={whole ? fill(only) : GREY} />
                  {!whole && (
                    <>
                      <clipPath id={`${id}c`}><path d={shape.d} /></clipPath>
                      <g clipPath={`url(#${id}c)`}>
                        {regions.map((r) => (
                          <polygon key={r.part} points={r.poly} fill={fill(r.part)} opacity={dimmed(picked, slug, r.part) ? 0.5 : 1}
                            stroke="#4a5465" strokeWidth="2.6" onClick={() => onPick(slug, r.part)} />
                        ))}
                      </g>
                    </>
                  )}
                  {shape.g && (
                    <g pointerEvents="none">
                      <path d={shape.d} fill={`url(#${id})`} />
                      <path d={shape.f} fill="none" stroke="#1a2130" strokeOpacity=".3" strokeWidth="2" />
                      <path d={shape.f} fill="none" transform="translate(2.4 .8)" stroke="#fff" strokeOpacity=".22" strokeWidth="1.6" />
                    </g>
                  )}
                  <path d={shape.d} fill="none" stroke="#4a5465" strokeWidth="2.6" pointerEvents="none" />
                </g>
              );
            })}
          </svg>
        );
      })}
    </div>
  );
}

const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;
const VERTEX = `attribute vec2 shade;attribute float fiber;attribute vec4 heat;varying vec3 vN,vP;varying vec2 vS;varying float vF;varying vec4 vH;
void main(){vN=normalMatrix*normal;vec4 p=modelViewMatrix*vec4(position,1.);vP=p.xyz;vS=shade;vF=fiber;vH=heat;gl_Position=projectionMatrix*p;}`;
const FRAGMENT = `varying vec3 vN,vP;varying vec2 vS;varying float vF;varying vec4 vH;
void main(){
 float bone=step(.25,vH.a)*step(vH.a,.45);float on=step(.7,vH.a);float dim=step(.45,vH.a)*step(vH.a,.7)+step(.7,vH.a)*step(vH.a,.9);
 float ao=clamp(pow(vS.x,.4)*1.12,.0,1.);ao=ao*ao;float tendon=smoothstep(.45,.8,vS.y)*(1.-bone);
 vec3 n=normalize(vN);if(!gl_FrontFacing)n=-n;vec3 v=normalize(-vP);
 float w=fwidth(vF);float s=abs(fract(vF)-.5)*2.;float line=smoothstep(.62,1.,s)*(1.-smoothstep(.25,.7,w))*(1.-bone)*(1.-.75*tendon);
 vec3 base=mix(vec3(.74,.78,.84),vec3(.88,.895,.91),tendon);base=mix(base,vec3(.86,.845,.80),bone);
 vec3 hot=vH.rgb*vH.rgb;vec3 c=base*base;c=mix(c,mix(hot,c,tendon*.55),on);
 c*=1.-.42*line;
 float key=max(dot(n,normalize(vec3(-.45,.65,.7))),0.);float fill=max(dot(n,normalize(vec3(.7,.1,.5))),0.);float rim=pow(1.-max(dot(n,v),0.),3.);
 float spec=pow(max(dot(n,normalize(normalize(vec3(-.45,.65,.7))+v)),0.),26.)*.16*(1.-line);
 vec3 o=c*(.42+.95*key+.3*fill)*mix(.45,1.,ao)+spec*ao+rim*vec3(.10,.15,.24)*ao;
 o*=1.-.45*dim;gl_FragColor=vec4(sqrt(clamp(o,0.,1.)),1.);}`;

async function loadModel(onProgress) {
  const res = await fetch('/body3d.json');
  if (!res.ok) throw new Error(`model ${res.status}`);
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(got);
  }
  return JSON.parse(await new Blob(chunks).text());
}

async function buildViewer(box, onProgress, handlers) {
  const [T, m] = await Promise.all([import('three'), loadModel(onProgress)]);
  const geometry = new T.BufferGeometry();
  const part = new Uint16Array(bytes(m.part));
  const heat = new Uint8Array(m.vertices * 4);
  geometry.setAttribute('position', new T.BufferAttribute(new Int16Array(bytes(m.position)), 3));
  geometry.setAttribute('normal', new T.BufferAttribute(new Int8Array(bytes(m.normal)), 4, true));
  geometry.setAttribute('shade', new T.BufferAttribute(new Uint8Array(bytes(m.shade)), 2, true));
  geometry.setAttribute('fiber', new T.BufferAttribute(Float32Array.from(new Uint16Array(bytes(m.fiber)), (v) => v / 1000), 1));
  geometry.setAttribute('heat', new T.BufferAttribute(heat, 4, true));
  geometry.setIndex(new T.BufferAttribute(new Uint32Array(bytes(m.index)), 1));
  const material = new T.ShaderMaterial({ vertexShader: VERTEX, fragmentShader: FRAGMENT, side: T.DoubleSide });
  const mesh = new T.Mesh(geometry, material);
  mesh.scale.setScalar(1e-4);
  const scene = new T.Scene();
  const pivot = new T.Group();
  pivot.add(mesh);
  scene.add(pivot);
  const camera = new T.PerspectiveCamera(24, 1, 0.1, 20);
  const renderer = new T.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1));
  renderer.outputColorSpace = T.LinearSRGBColorSpace;
  const canvas = renderer.domElement;
  canvas.tabIndex = 0;
  // Cỡ hiển thị do CSS giữ; bộ đệm vẽ (to hơn theo mật độ điểm ảnh) không được làm giãn trang
  canvas.style.width = '100%';
  canvas.style.height = '470px';
  let drawnWidth = 0;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', '3D');
  let yaw = -0.35; let zoom = 1; let frame = 0; let slow = 0; let seen = 0; let last = 0; let down = null;
  // Chỉ vẽ khi có thay đổi
  const render = () => {
    frame = 0;
    const width = box.clientWidth || 0;
    if (!width) return;
    // Chỉ cấp lại bộ đệm khi bề rộng đổi: làm mỗi khung hình thì xoay bị giật
    if (width !== drawnWidth) {
      drawnWidth = width;
      renderer.setSize(width, 470, false);
      camera.aspect = width / 470;
      camera.updateProjectionMatrix();
    }
    pivot.rotation.y = yaw;
    camera.position.set(0, zoom > 1 ? 1.22 : 0.87, 4.35 / zoom);
    camera.lookAt(0, zoom > 1 ? 1.22 : 0.87, 0);
    renderer.render(scene, camera);
  };
  const need = () => { if (!frame) frame = requestAnimationFrame(render); };
  const paint = (colorOf, picked) => {
    const table = m.parts.map(([name, slug, bone]) => {
      const piece = modelPart(name, slug);
      const color = colorOf(slug, piece);
      const dim = dimmed(picked, slug, piece);
      if (bone) return [0, 0, 0, 90];
      if (!color) return [0, 0, 0, dim ? 140 : 0];
      const n = parseInt(color.slice(1), 16);
      return [n >> 16, (n >> 8) & 255, n & 255, dim ? 210 : 255];
    });
    for (let i = 0; i < part.length; i += 1) heat.set(table[part[i]], i * 4);
    geometry.attributes.heat.needsUpdate = true;
    need();
  };
  const turn = (degrees) => {
    const to = (-degrees * Math.PI) / 180;
    const from = Math.atan2(Math.sin(yaw), Math.cos(yaw));
    const delta = Math.atan2(Math.sin(to - from), Math.cos(to - from));
    if (reducedMotion()) { yaw = to; need(); return; }
    const start = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - start) / 350);
      yaw = from + delta * (1 - (1 - k) ** 3);
      need();
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
  canvas.onpointerdown = (e) => { down = { x: e.clientX, y: e.clientY, yaw, moved: 0 }; canvas.setPointerCapture(e.pointerId); last = 0; };
  canvas.onpointermove = (e) => {
    if (!down) return;
    const dx = e.clientX - down.x;
    down.moved = Math.max(down.moved, Math.hypot(dx, e.clientY - down.y));
    yaw = down.yaw + dx * 0.011;
    need();
    const now = performance.now();
    if (last) { seen += 1; if (now - last > 90) slow += 1; }
    last = now;
    if (seen > 40 && slow / seen > 0.5) { seen = 0; slow = 0; handlers.current.slow(); }
  };
  canvas.onpointercancel = () => { down = null; };
  canvas.onpointerup = (e) => {
    const start = down;
    down = null;
    if (!start || start.moved > 8) return;
    const rect = canvas.getBoundingClientRect();
    const ray = new T.Raycaster();
    ray.setFromCamera(new T.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, 1 - ((e.clientY - rect.top) / rect.height) * 2), camera);
    const hit = ray.intersectObject(mesh)[0];
    if (hit) {
      const [name, slug] = m.parts[part[hit.face.a]];
      handlers.current.pick(slug, modelPart(name, slug));
    }
  };
  canvas.onkeydown = (e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { yaw += e.key === 'ArrowLeft' ? -0.3 : 0.3; need(); e.preventDefault(); } };
  const resize = new ResizeObserver(need);
  resize.observe(box);
  return {
    canvas,
    paint,
    turn,
    zoom: () => { zoom = zoom > 1 ? 1 : 1.9; need(); return zoom > 1; },
    dispose: () => { resize.disconnect(); cancelAnimationFrame(frame); geometry.dispose(); material.dispose(); renderer.dispose(); }
  };
}

function Solid({ colorOf, picked, onPick, data, onFail }) {
  const t = useLang();
  const box = useRef(null);
  const viewer = useRef(null);
  const [loaded, setLoaded] = useState(false);
  const [progress, setProgress] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  const handlers = useRef({});
  handlers.current = { pick: onPick, slow: () => onFail(t('u_body_slow')) };
  useEffect(() => {
    let cancelled = false;
    buildViewer(box.current, (got) => !cancelled && setProgress(got), handlers).then((made) => {
      if (cancelled) { made.dispose(); return; }
      viewer.current = made;
      box.current.appendChild(made.canvas);
      setLoaded(true);
    }).catch((error) => { console.warn(error); if (!cancelled) onFail(t('u_body_failed')); });
    return () => { cancelled = true; viewer.current?.dispose(); viewer.current = null; };
  }, []);
  useEffect(() => { if (loaded) viewer.current?.paint(colorOf, picked); }, [loaded, picked, data]);
  return (
    <>
      {!loaded && <p className="py-8 text-center text-sm">{t('u_body_loading', (progress / 1e6).toFixed(1))}</p>}
      <div ref={box} className="body-solid" />
      {loaded && (
        <div className="seg">
          {[['front', 0], ['side', 90], ['back', 180]].map(([key, angle]) => <button type="button" key={key} onClick={() => viewer.current.turn(angle)}>{t(`u_body_${key}`)}</button>)}
          <button type="button" onClick={() => setZoomed(viewer.current.zoom())}>{zoomed ? t('u_body_whole') : t('u_body_zoom')}</button>
        </div>
      )}
    </>
  );
}
