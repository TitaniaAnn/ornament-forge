// The 3D viewer. three.js is a separate chunk that loads the first time someone opens it.

export interface Shown { stl: ArrayBuffer; colour: number; shift?: number }

export interface Viewer { close(): void }

export async function view(stage: HTMLElement, parts: Shown[], alive: () => boolean): Promise<Viewer | null> {
  const THREE = await import("three");
  const { STLLoader } = await import("three/addons/loaders/STLLoader.js");
  const { OrbitControls } = await import("three/addons/controls/OrbitControls.js");
  if (!alive()) return null;

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(devicePixelRatio);
  stage.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf4efe7);
  const cam = new THREE.PerspectiveCamera(35, 1, 0.1, 5000);
  scene.add(new THREE.HemisphereLight(0xffffff, 0xb9a48f, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(80, -120, 200);
  scene.add(sun);

  const loader = new STLLoader(), group = new THREE.Group();
  for (const p of parts) {
    const geometry = loader.parse(p.stl);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: p.colour, roughness: 0.55, metalness: 0, flatShading: true }));
    mesh.position.x = p.shift ?? 0;
    group.add(mesh);
  }
  scene.add(group);
  const box = new THREE.Box3().setFromObject(group), size = box.getSize(new THREE.Vector3()).length();
  group.position.sub(box.getCenter(new THREE.Vector3()));
  cam.up.set(0, 0, 1);
  cam.position.set(size * 0.35, -size * 0.95, size * 0.85);
  const ctl = new OrbitControls(cam, renderer.domElement);
  ctl.enableDamping = true;

  const fit = (): void => {
    const { width, height } = stage.getBoundingClientRect();
    renderer.setSize(width, height);
    cam.aspect = width / Math.max(1, height);
    cam.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(fit);
  ro.observe(stage);
  fit();
  let raf = 0;
  const tick = (): void => { ctl.update(); renderer.render(scene, cam); raf = requestAnimationFrame(tick); };
  tick();

  return {
    close() {
      cancelAnimationFrame(raf);
      ro.disconnect();
      ctl.dispose();
      group.traverse((o) => {
        const m = o as import("three").Mesh;
        if (m.geometry) { m.geometry.dispose(); (m.material as import("three").Material).dispose(); }
      });
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
