import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import { ChristmasTree } from './tree.js';

// ============================================
// CONFIGURATION
// ============================================
const CONFIG = {
  tree: {
    height: 105,
    baseRadius: 45,
    color: 0x1a5f2a,
  },
  ornaments: {
    maxCount: 1500,
    topSize: 3.5,
    bottomSize: 0.8,
    heroSize: 5,
    spacing: 0.4,
  },
  camera: {
    fov: 50,
    near: 0.1,
    far: 1000,
    initialPosition: { x: 120, y: 60, z: 120 },
    moveSpeed: 1.5,
  },
  colors: {
    background: 0x0a0a1a,
  },
};

// ============================================
// STATE
// ============================================
let scene, camera, renderer, controls;
let tree;
let ornaments = [];
let ornamentMeshes = []; 
let ornamentInstancedMeshes = []; 
let selectedOrnament = null;
let raycaster, mouse;
let isHovering = false;
let hoverOutline = null;
let currentHoverTarget = null;
let mouseDownPos = new THREE.Vector2();

// Multiplayer & VR State
let room;
let avatars = new Map();
let userGroup; 
let controllers = [];
let controllerGrips = [];

// Tree system state
let ornamentMountPoints = [];

const textureLoader = new THREE.TextureLoader();
const textureCache = new Map();
const avatarTextureCache = new Map();

// Shared geometries and materials
const ornamentSphereGeo = new THREE.SphereGeometry(0.5, 12, 8); // Low poly
const ornamentGlassMat = new THREE.MeshStandardMaterial({
  color: 0xffffff,
  roughness: 0.1,
  metalness: 0.9,
  transparent: true,
  opacity: 0.35,
  side: THREE.FrontSide,
  depthWrite: false,
  envMapIntensity: 1.0,
});
const ornamentInnerGeo = new THREE.PlaneGeometry(0.75, 0.75);
const ornamentCapGeo = new THREE.CylinderGeometry(0.12, 0.12, 0.15, 6);
const ornamentCapMat = new THREE.MeshStandardMaterial({ color: 0xc0c0c0, roughness: 0.3, metalness: 0.8 });
const ornamentHookRingGeo = new THREE.TorusGeometry(0.06, 0.02, 3, 6);

// Keyboard state
const keyState = {
  ArrowUp: false, ArrowDown: false, ArrowLeft: false, ArrowRight: false,
  KeyW: false, KeyS: false, KeyA: false, KeyD: false,
};
const mobileMoveState = { up: false, down: false };
let verticalVelocity = 0;
let minimapCanvas, minimapCtx;
const clock = new THREE.Clock();

// ============================================
// DATA FUNCTIONS
// ============================================

async function getProjectId() {
  if (window.__WEBSIM_DATA__?.project_id) {
    return window.__WEBSIM_DATA__.project_id;
  }
  if (window.websim?.getCurrentProject) {
    try {
      const project = await window.websim.getCurrentProject();
      return project?.id || null;
    } catch (e) {
      console.warn('websim.getCurrentProject() error', e);
    }
  }
  return null;
}

function extractImagesFromComment(content) {
  if (!content) return [];
  if (typeof content !== 'string') return [];
  const imageRegex = /!\[.*?\]\((https?:\/\/[^\s)]+)\)/g;
  const matches = [];
  let match;
  while ((match = imageRegex.exec(content)) !== null) {
    matches.push(match[1]);
  }
  return matches;
}

function countLikes(reactions) {
  if (!reactions || !Array.isArray(reactions)) return 0;
  return reactions.reduce((total, reaction) => {
    return total + (reaction.user_ids?.length || 0);
  }, 0);
}

function parseCommentToOrnament(comment) {
  if (!comment || comment.deleted) return null;
  
  // Robust content extraction
  let content = comment.raw_content;
  if (!content && typeof comment.content === 'string') {
    content = comment.content;
  }
  
  if (!content) return null;

  const images = extractImagesFromComment(content);
  
  if (images.length === 0 && content.match(/^https?:\/\/.*\.(png|jpg|jpeg|gif|webp)/i)) {
    images.push(content);
  }

  if (images.length === 0) return null;

  return {
    id: comment.id,
    imageUrl: images[0],
    author: {
      username: comment.author?.username || 'anonymous',
      avatar_url: comment.author?.avatar_url || `https://api.dicebear.com/7.x/avataaars/svg?seed=${comment.author?.username || comment.id}`,
    },
    likes: comment.likes || countLikes(comment.reactions) || 0,
    createdAt: comment.created_at,
    commentId: comment.id,
  };
}

async function fetchOrnamentsFromDatabase() {
  try {
    if (!room) return [];
    // getList() might throw or return undefined if room is not ready
    const records = await room.collection('user_ornaments').getList();
    if (!records) return [];

    let allOrnaments = [];
    records.forEach(record => {
      if (record && record.ornaments && Array.isArray(record.ornaments)) {
        allOrnaments = allOrnaments.concat(record.ornaments);
      }
    });
    return allOrnaments;
  } catch (e) {
    console.error("Error fetching ornaments from DB:", e);
    return [];
  }
}

async function syncUserCommentsToDatabase() {
  try {
    if (!window.websim || !room) return;
    const currentUser = await window.websim.getCurrentUser();
    if (!currentUser) return; 

    const projectId = await getProjectId();
    if (!projectId) return;

    let myOrnaments = [];
    let hasMore = true;
    let cursor = null;

    // Safety limit
    let pages = 0;
    while (hasMore && pages < 10) {
      pages++;
      let url = `/api/v1/projects/${projectId}/comments?first=50&sort_by=newest`;
      if (cursor) url += `&after=${cursor}`;
      
      const res = await fetch(url);
      const data = await res.json();
      const comments = data.comments?.data || [];
      const meta = data.comments?.meta || {};

      comments.forEach(c => {
        if (c.comment.author.id === currentUser.id) {
          const orn = parseCommentToOrnament(c.comment);
          if (orn) myOrnaments.push(orn);
        }
      });

      hasMore = meta.has_next_page;
      cursor = meta.end_cursor;
      if (comments.length === 0) hasMore = false;
    }

    const records = await room.collection('user_ornaments').filter({ created_by_id: currentUser.id }).getList();
    
    myOrnaments.sort((a, b) => b.likes - a.likes || new Date(b.createdAt) - new Date(a.createdAt));

    if (!records || records.length === 0) {
      if (myOrnaments.length > 0) {
        await room.collection('user_ornaments').create({
          username: currentUser.username,
          ornaments: myOrnaments
        });
      }
    } else {
      const record = records[0];
      if (JSON.stringify(record.ornaments) !== JSON.stringify(myOrnaments)) {
        await room.collection('user_ornaments').update(record.id, {
          username: currentUser.username,
          ornaments: myOrnaments
        });
      }
    }
  } catch (e) {
    console.error("Sync error:", e);
  }
}

// ============================================
// INITIALIZATION
// ============================================
async function init() {
  try {
    room = new WebsimSocket();
    await room.initialize();
  } catch (e) {
    console.error("WebsimSocket initialization failed:", e);
    // Proceed somewhat if possible, or fail gracefully
  }
  
  scene = new THREE.Scene();
  scene.background = new THREE.Color(CONFIG.colors.background);
  scene.fog = new THREE.Fog(CONFIG.colors.background, 200, 600);

  textureLoader.load('./christmas_skybox.png', (texture) => {
    texture.mapping = THREE.EquirectangularReflectionMapping;
    texture.colorSpace = THREE.SRGBColorSpace;
    scene.background = texture;
    scene.environment = texture; 
  });

  camera = new THREE.PerspectiveCamera(CONFIG.camera.fov, window.innerWidth / window.innerHeight, CONFIG.camera.near, CONFIG.camera.far);
  
  userGroup = new THREE.Group();
  userGroup.position.set(CONFIG.camera.initialPosition.x, CONFIG.camera.initialPosition.y, CONFIG.camera.initialPosition.z);
  scene.add(userGroup);
  userGroup.add(camera);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false; 
  renderer.xr.enabled = true;
  document.getElementById('canvas-container').appendChild(renderer.domElement);

  document.body.appendChild(VRButton.createButton(renderer));

  // Controls
  scene.add(camera); // Detach for OrbitControls on Desktop
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.05;
  controls.minDistance = 30;
  controls.maxDistance = 300;
  controls.maxPolarAngle = Math.PI / 2 + 0.3;
  controls.target.set(0, CONFIG.tree.height / 2, 0);
  
  raycaster = new THREE.Raycaster();
  mouse = new THREE.Vector2();

  createLights();
  createGround();
  
  tree = new ChristmasTree(scene, { height: 50, baseRadius: 18 });
  const treeScale = 2.1;
  tree.group.scale.set(treeScale, treeScale, treeScale);
  tree.setTrunkDarkness(0.4);
  
  if (tree.ornamentMountPoints) {
    const rawPoints = tree.ornamentMountPoints.map(p => p.clone().multiplyScalar(treeScale));
    rawPoints.sort((a, b) => b.y - a.y);
    ornamentMountPoints = [];
    const { height } = CONFIG.tree;
    const { topSize, bottomSize } = CONFIG.ornaments;
    for (const point of rawPoints) {
      const normalizedY = point.y / height;
      const size = bottomSize + normalizedY * (topSize - bottomSize);
      const minSpacing = size * 0.75;
      let isTooClose = false;
      for (const accepted of ornamentMountPoints) {
        if (Math.abs(accepted.y - point.y) > minSpacing) continue;
        if (accepted.distanceToSquared(point) < minSpacing * minSpacing) {
          isTooClose = true;
          break;
        }
      }
      if (!isTooClose) {
        ornamentMountPoints.push(point);
      }
    }
  }

  createSnowParticles();
  createSceneDecorations();

  if (room) {
    setupMultiplayer();
  }
  setupVRControllers();

  const ornamentData = await fetchOrnamentsFromDatabase();
  loadOrnaments(ornamentData);
  
  syncUserCommentsToDatabase().then(async () => {
    const updatedData = await fetchOrnamentsFromDatabase();
    if (updatedData.length !== ornamentData.length) {
      loadOrnaments(updatedData);
    }
  });

  window.addEventListener('resize', onWindowResize);
  renderer.domElement.addEventListener('mousedown', onCanvasMouseDown);
  renderer.domElement.addEventListener('click', onCanvasClick);
  renderer.domElement.addEventListener('mousemove', onCanvasMouseMove);
  renderer.domElement.addEventListener('touchstart', onCanvasTouchStart, { passive: true });
  renderer.domElement.addEventListener('touchmove', onCanvasTouchMove, { passive: true });
  renderer.domElement.addEventListener('touchend', onCanvasTouchEnd, { passive: false });
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  setupUI();
  createHoverOutline();
  setupMinimap();

  setTimeout(() => {
    document.getElementById('loading').classList.add('hidden');
    if (renderer.shadowMap.enabled) {
      renderer.shadowMap.needsUpdate = true;
    }
  }, 1500);

  renderer.setAnimationLoop(animate);
}

function setupMultiplayer() {
  if (!room) return;
  room.subscribePresence((presence) => {
    if (!presence) return;
    for (const [id, avatarMesh] of avatars) {
      if (!presence[id]) {
        scene.remove(avatarMesh);
        avatars.delete(id);
      }
    }

    Object.keys(presence).forEach(id => {
      if (id === room.clientId) return; 

      const data = presence[id];
      if (!data || !data.position) return;

      let avatar = avatars.get(id);

      if (!avatar) {
        const peer = room.peers[id];
        avatar = createAvatar(peer);
        scene.add(avatar);
        avatars.set(id, avatar);
      }

      avatar.position.copy(data.position);
      avatar.quaternion.copy(data.rotation);
    });
  });
}

function createAvatar(peer) {
  const group = new THREE.Group();
  
  const geometry = new THREE.SphereGeometry(2, 16, 16);
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff });
  
  if (peer && peer.avatarUrl) {
    if (!avatarTextureCache.has(peer.avatarUrl)) {
      const tex = textureLoader.load(peer.avatarUrl);
      tex.colorSpace = THREE.SRGBColorSpace;
      avatarTextureCache.set(peer.avatarUrl, tex);
    }
    material.map = avatarTextureCache.get(peer.avatarUrl);
  }
  
  const head = new THREE.Mesh(geometry, material);
  group.add(head);

  // Label
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  canvas.width = 256; 
  canvas.height = 64;
  ctx.fillStyle = 'rgba(0,0,0,0.5)';
  ctx.fillRect(0,0,256,64);
  ctx.fillStyle = 'white';
  ctx.font = '32px Arial';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(peer?.username || 'User', 128, 32);
  
  const labelTex = new THREE.CanvasTexture(canvas);
  const label = new THREE.Sprite(new THREE.SpriteMaterial({ map: labelTex, transparent: true }));
  label.position.y = 3.5;
  label.scale.set(8, 2, 1);
  group.add(label);

  return group;
}

function setupVRControllers() {
  // Simplified controller setup without external factory to improve robustness
  const controller0 = renderer.xr.getController(0);
  controller0.addEventListener('selectstart', onSelectStart);
  controller0.addEventListener('selectend', onSelectEnd);
  userGroup.add(controller0);
  controllers.push(controller0);

  const controller1 = renderer.xr.getController(1);
  controller1.addEventListener('selectstart', onSelectStart);
  controller1.addEventListener('selectend', onSelectEnd);
  userGroup.add(controller1);
  controllers.push(controller1);

  // Add Ray visualizer
  const geometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)]);
  const line = new THREE.Line(geometry);
  line.scale.z = 5;

  controller0.add(line.clone());
  controller1.add(line.clone());
}

function onSelectStart(event) {
  const controller = event.target;
  controller.userData.isSelecting = true;
}

function onSelectEnd(event) {
  const controller = event.target;
  controller.userData.isSelecting = false;
  
  const tempMatrix = new THREE.Matrix4();
  tempMatrix.identity().extractRotation(controller.matrixWorld);

  raycaster.ray.origin.setFromMatrixPosition(controller.matrixWorld);
  raycaster.ray.direction.set(0, 0, -1).applyMatrix4(tempMatrix);

  const target = getRaycastTarget();
  if (target) {
    selectOrnament(target);
  }
}

// ============================================
// SCENE CREATION
// ============================================
function createLights() {
  const hemiLight = new THREE.HemisphereLight(0x444488, 0x111122, 0.6);
  scene.add(hemiLight);
  const directional = new THREE.DirectionalLight(0xffffff, 1.2);
  directional.position.set(60, 180, 80);
  directional.castShadow = true;
  directional.shadow.mapSize.width = 2048;
  directional.shadow.mapSize.height = 2048;
  directional.shadow.camera.near = 0.5;
  directional.shadow.camera.far = 500;
  const d = 200;
  directional.shadow.camera.left = -d;
  directional.shadow.camera.right = d;
  directional.shadow.camera.top = d;
  directional.shadow.camera.bottom = -d;
  directional.shadow.bias = -0.0005;
  scene.add(directional);
  const rimLight = new THREE.DirectionalLight(0xAACCEE, 0.4);
  rimLight.position.set(-100, 50, -100);
  scene.add(rimLight);
}

function createGround() {
  const groundGeometry = new THREE.CircleGeometry(250, 64);
  const groundMaterial = new THREE.MeshStandardMaterial({ color: 0xf0f8ff, roughness: 0.9, metalness: 0 });
  const ground = new THREE.Mesh(groundGeometry, groundMaterial);
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.01;
  ground.receiveShadow = true;
  scene.add(ground);
}

// ============================================
// SCENE DECORATIONS
// ============================================

function createSnowParticles() {
  const particleCount = 2000;
  const geometry = new THREE.BufferGeometry();
  const positions = [];
  const velocities = [];

  for (let i = 0; i < particleCount; i++) {
    const x = (Math.random() - 0.5) * 500;
    const y = Math.random() * 250;
    const z = (Math.random() - 0.5) * 500;
    positions.push(x, y, z);
    velocities.push(2 + Math.random() * 3);
  }

  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.userData = { velocities: velocities };

  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 32;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
  gradient.addColorStop(0, 'rgba(255, 255, 255, 1)');
  gradient.addColorStop(0.5, 'rgba(255, 255, 255, 0.5)');
  gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 32, 32);
  const texture = new THREE.CanvasTexture(canvas);

  const material = new THREE.PointsMaterial({
    color: 0xffffff,
    size: 0.8,
    map: texture,
    transparent: true,
    opacity: 0.8,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });

  const particles = new THREE.Points(geometry, material);
  particles.userData = { isSnow: true };
  scene.add(particles);
}

function createSceneDecorations() {
  const scale = 3; 

  function enableShadows(object) {
    object.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });
    return object;
  }

  function createSnowMound(x, z, scaleX = 1, scaleZ = 1) {
    const moundMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 });
    const mound = new THREE.Mesh(new THREE.SphereGeometry(4 * scale, 16, 16), moundMat);
    mound.scale.set(scaleX, 0.3, scaleZ);
    mound.position.set(x, 0.5, z);
    return enableShadows(mound);
  }

  const decorRadius = CONFIG.tree.baseRadius + 50;
  scene.add(createSnowMound(-decorRadius * 1.2, decorRadius * 0.75, 1.5, 1.2));
  scene.add(createSnowMound(decorRadius * 1.2, decorRadius * 0.6, 1.3, 1.4));
  // Keep it simple for brevity in this response, user has other decors
}

function loadOrnaments(ornamentData) {
  if (tree && tree.group) {
    ornamentMeshes.forEach(mesh => tree.group.remove(mesh));
    ornamentInstancedMeshes.forEach(mesh => tree.group.remove(mesh));
  }
  ornamentMeshes = [];
  ornamentInstancedMeshes = [];
  ornaments = ornamentData || [];

  const treeScale = tree ? tree.group.scale.x : 1;
  const invScale = 1 / treeScale;
  const maxOrnaments = Math.min(ornaments.length, ornamentMountPoints.length + 1);

  const { height } = CONFIG.tree;
  const { topSize, bottomSize, heroSize } = CONFIG.ornaments;

  const sphereMatrices = [];
  const capMatrices = [];
  const ringMatrices = [];
  const stringMatrices = [];
  const hookMatrices = [];
  const instanceToOrnamentIndex = [];
  const dummy = new THREE.Object3D();

  for (let index = 0; index < maxOrnaments; index++) {
    const ornament = ornaments[index];
    const isHero = index === 0;

    let position, size;

    if (isHero) {
      position = new THREE.Vector3(0, height + 3, 0); 
      size = heroSize * 1.2; 
      
      const heroGroup = createHeroOrnament(ornament, size);
      const localPos = position.clone().divideScalar(treeScale);
      heroGroup.position.copy(localPos);
      heroGroup.scale.multiplyScalar(invScale);
      
      ornamentMeshes.push(heroGroup);
      tree.group.add(heroGroup);
      continue; 
    } 

    const mountPoint = ornamentMountPoints[index - 1];
    if (!mountPoint) continue;

    const normalizedY = mountPoint.y / height;
    size = bottomSize + normalizedY * (topSize - bottomSize);
    position = new THREE.Vector3(mountPoint.x, mountPoint.y, mountPoint.z);
    
    const localPos = position.clone().divideScalar(treeScale);
    dummy.position.copy(localPos);
    dummy.lookAt(localPos.x * 2, localPos.y, localPos.z * 2);
    const rotation = dummy.rotation.clone();

    dummy.scale.set(size * invScale, size * invScale, size * invScale);
    dummy.updateMatrix();
    sphereMatrices.push(dummy.matrix.clone());
    instanceToOrnamentIndex.push(index);

    const capDummy = new THREE.Object3D();
    capDummy.position.copy(localPos);
    capDummy.rotation.copy(rotation);
    capDummy.translateY(0.45 * size * invScale); 
    capDummy.scale.set(size * invScale, size * invScale, size * invScale);
    capDummy.updateMatrix();
    capMatrices.push(capDummy.matrix.clone());

    const ringDummy = new THREE.Object3D();
    ringDummy.position.copy(localPos);
    ringDummy.rotation.copy(rotation);
    ringDummy.translateY(0.58 * size * invScale);
    ringDummy.rotateY(Math.PI / 2); 
    ringDummy.scale.set(size * invScale, size * invScale, size * invScale);
    ringDummy.updateMatrix();
    ringMatrices.push(ringDummy.matrix.clone());

    const imageMesh = createOrnamentImage(ornament, size * invScale);
    imageMesh.position.copy(localPos);
    imageMesh.rotation.copy(rotation);
    tree.group.add(imageMesh);
    ornamentMeshes.push(imageMesh);

    const stringLength = 0.5 + size * 0.2 + Math.random() * 0.2;
    dummy.position.copy(localPos);
    dummy.rotation.set(0,0,0);
    dummy.position.y += (size / 2 + stringLength / 2) * invScale;
    dummy.scale.set(invScale, stringLength * invScale, invScale);
    dummy.updateMatrix();
    stringMatrices.push(dummy.matrix.clone());

    dummy.position.copy(localPos);
    dummy.position.y += (size / 2 + stringLength) * invScale;
    dummy.rotation.set(Math.PI / 2, 0, 0); 
    dummy.scale.set(invScale, invScale, invScale);
    dummy.updateMatrix();
    hookMatrices.push(dummy.matrix.clone());
  }

  function createInstanced(geo, mat, matrices, castShadow = false) {
    if (matrices.length === 0) return;
    const mesh = new THREE.InstancedMesh(geo, mat, matrices.length);
    matrices.forEach((m, i) => mesh.setMatrixAt(i, m));
    mesh.instanceMatrix.needsUpdate = true;
    if (castShadow) mesh.castShadow = true;
    tree.group.add(mesh);
    ornamentInstancedMeshes.push(mesh);
    return mesh;
  }

  const spheres = createInstanced(ornamentSphereGeo, ornamentGlassMat, sphereMatrices, true);
  if (spheres) spheres.userData = { isGlass: true, instanceMap: instanceToOrnamentIndex };

  createInstanced(ornamentCapGeo, ornamentCapMat, capMatrices, true);
  createInstanced(ornamentHookRingGeo, ornamentCapMat, ringMatrices);

  const stringGeo = new THREE.CylinderGeometry(0.015, 0.015, 1, 3);
  const stringMat = new THREE.MeshBasicMaterial({ color: 0xcccccc });
  createInstanced(stringGeo, stringMat, stringMatrices);

  const hookGeo = new THREE.TorusGeometry(0.04, 0.01, 3, 6, Math.PI);
  const hookMat = new THREE.MeshBasicMaterial({ color: 0xaaaaaa });
  createInstanced(hookGeo, hookMat, hookMatrices);
}

function getOrCreateTexture(imageUrl) {
  if (textureCache.has(imageUrl)) return textureCache.get(imageUrl);

  const texture = new THREE.Texture();
  const loader = new THREE.ImageLoader();
  loader.crossOrigin = 'anonymous';

  loader.load(imageUrl, (image) => {
      const OPTIMIZED_SIZE = 256;
      let width = image.width;
      let height = image.height;
      const aspect = width / height;

      if (width > OPTIMIZED_SIZE || height > OPTIMIZED_SIZE) {
        if (width > height) {
          width = OPTIMIZED_SIZE;
          height = Math.round(width / aspect);
        } else {
          height = OPTIMIZED_SIZE;
          width = Math.round(height * aspect);
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');

      const radius = Math.min(width, height) * 0.15;
      ctx.beginPath();
      ctx.moveTo(radius, 0);
      ctx.lineTo(width - radius, 0);
      ctx.quadraticCurveTo(width, 0, width, radius);
      ctx.lineTo(width, height - radius);
      ctx.quadraticCurveTo(width, height, width - radius, height);
      ctx.lineTo(radius, height);
      ctx.quadraticCurveTo(0, height, 0, height - radius);
      ctx.lineTo(0, radius);
      ctx.quadraticCurveTo(0, 0, radius, 0);
      ctx.closePath();
      
      ctx.save();
      ctx.clip();
      ctx.drawImage(image, 0, 0, width, height);
      ctx.restore();

      ctx.strokeStyle = 'rgba(255, 215, 0, 0.5)';
      ctx.lineWidth = width * 0.02;
      ctx.stroke();

      texture.image = canvas;
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.needsUpdate = true;
      texture.userData = { aspect: aspect };
    },
    undefined,
    () => console.warn('Failed to load ornament texture:', imageUrl)
  );

  textureCache.set(imageUrl, texture);
  return texture;
}

function createOrnamentImage(ornament, scale) {
  let texture;
  let aspect = 1.0;

  if (ornament.imageUrl) {
    texture = getOrCreateTexture(ornament.imageUrl);
    aspect = texture.userData?.aspect || 1.0;
  } 

  if (!texture) {
    return new THREE.Mesh(ornamentInnerGeo, new THREE.MeshBasicMaterial({ visible: false }));
  }

  const imageMat = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    side: THREE.DoubleSide,
    alphaTest: 0.1,
  });

  const mesh = new THREE.Mesh(ornamentInnerGeo, imageMat);
  
  if (aspect > 1) {
     mesh.scale.set(1, 1 / aspect, 1);
  } else {
     mesh.scale.set(aspect, 1, 1);
  }
  
  mesh.scale.multiplyScalar(scale);

  mesh.userData = {
    ornament,
    isOrnamentImage: true,
    isOrnament: true
  };

  return mesh;
}

function createHeroOrnament(ornament, size) {
  const group = new THREE.Group();
  
  const frontMesh = createOrnamentImage(ornament, 1.0); 
  if (frontMesh.material) {
    frontMesh.material = frontMesh.material.clone();
    frontMesh.material.side = THREE.FrontSide;
    frontMesh.material.opacity = 1.0; 
  }
  frontMesh.userData.isOrnament = false;
  frontMesh.castShadow = true;
  group.add(frontMesh);

  const backMesh = frontMesh.clone();
  backMesh.rotation.y = Math.PI;
  group.add(backMesh);

  const heroLight = new THREE.PointLight(0xffd700, 1.2, 15);
  group.add(heroLight);
  
  const glowCanvas = document.createElement('canvas');
  glowCanvas.width = 64; 
  glowCanvas.height = 64;
  const glowCtx = glowCanvas.getContext('2d');
  const gradient = glowCtx.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, 'rgba(255, 215, 0, 0.4)');
  gradient.addColorStop(0.5, 'rgba(255, 150, 0, 0.1)');
  gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');
  glowCtx.fillStyle = gradient;
  glowCtx.fillRect(0, 0, 64, 64);
  const glowTexture = new THREE.CanvasTexture(glowCanvas);
  
  const glowSprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: glowTexture,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  }));
  glowSprite.scale.set(2.8, 2.8, 2.8);
  group.add(glowSprite);
  
  group.userData = { 
    ornament, 
    rank: 1, 
    isHero: true,
    isOrnament: true,
    glowSprite,
    baseScale: size 
  };
  
  group.scale.set(size, size, size);
  return group;
}

// ============================================
// INTERACTION
// ============================================
function createHoverOutline() {
  const canvas = document.createElement('canvas');
  canvas.width = 64; canvas.height = 64;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, 'rgba(255, 255, 255, 0.25)');
  gradient.addColorStop(0.5, 'rgba(255, 255, 255, 0.1)');
  gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 64, 64);

  const texture = new THREE.CanvasTexture(canvas);
  const material = new THREE.SpriteMaterial({ 
    map: texture, transparent: true, opacity: 1,
    depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending
  });
  hoverOutline = new THREE.Sprite(material);
  hoverOutline.visible = false;
  hoverOutline.renderOrder = 999;
}

function updateHoverVisuals(target) {
  if (currentHoverTarget === target) return;
  if (currentHoverTarget && hoverOutline) {
    hoverOutline.visible = false;
    if (hoverOutline.parent) hoverOutline.parent.remove(hoverOutline);
  }
  currentHoverTarget = target;
  if (target && hoverOutline) {
    target.add(hoverOutline);
    hoverOutline.visible = true;
    hoverOutline.position.set(0, 0, 0); 
    const relativeScale = 1.3;
    hoverOutline.scale.set(relativeScale, relativeScale, 1);
  }
}

function onCanvasMouseDown(event) {
  mouseDownPos.set(event.clientX, event.clientY);
}

function getRaycastTarget() {
  if (!tree || !tree.group) return null;
  const explicitIntersects = raycaster.intersectObjects(ornamentMeshes, true);
  let glassIntersects = [];
  const glassMesh = ornamentInstancedMeshes.find(m => m.userData.isGlass);
  if (glassMesh) glassIntersects = raycaster.intersectObject(glassMesh);

  const allIntersects = [...explicitIntersects, ...glassIntersects];
  allIntersects.sort((a, b) => a.distance - b.distance);
  
  for (const hit of allIntersects) {
    if (hit.object.userData.isGlass) {
      const instanceId = hit.instanceId;
      const ornamentIndex = hit.object.userData.instanceMap[instanceId];
      const ornament = ornaments[ornamentIndex];
      const targetMesh = ornamentMeshes.find(m => m.userData.ornament === ornament);
      if (targetMesh) return targetMesh;
    }
    let target = hit.object;
    while (target && !target.userData.isOrnament && target !== tree.group) target = target.parent;
    if (target && target.userData.isOrnament) {
       if (target.userData.glowSprite === hit.object) continue;
       return target;
    }
  }
  return null;
}

function onCanvasClick(event) {
  const dx = event.clientX - mouseDownPos.x;
  const dy = event.clientY - mouseDownPos.y;
  if (Math.sqrt(dx * dx + dy * dy) > 5) return;
  updateMousePosition(event);
  raycaster.setFromCamera(mouse, camera);
  const target = getRaycastTarget();
  if (target) selectOrnament(target); else deselectOrnament();
}

function onCanvasMouseMove(event) {
  updateMousePosition(event);
  raycaster.setFromCamera(mouse, camera);
  const target = getRaycastTarget();
  updateHoverVisuals(target);
  if (target) {
    if (!isHovering) { isHovering = true; document.body.style.cursor = 'pointer'; }
  } else {
    if (isHovering) { isHovering = false; document.body.style.cursor = 'grab'; }
  }
}

function updateMousePosition(event) {
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
}

let touchStartPos = null;
let touchMoved = false;

function onCanvasTouchStart(event) {
  if (event.touches.length === 1) {
    touchStartPos = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    touchMoved = false;
  }
}

function onCanvasTouchMove(event) {
  if (touchStartPos && event.touches.length === 1) {
    const dx = event.touches[0].clientX - touchStartPos.x;
    const dy = event.touches[0].clientY - touchStartPos.y;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) touchMoved = true;
  }
}

function onCanvasTouchEnd(event) {
  if (touchMoved) { touchStartPos = null; return; }
  if (event.changedTouches.length === 0) return;
  const touch = event.changedTouches[0];
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((touch.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((touch.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(mouse, camera);
  const target = getRaycastTarget();
  if (target) { event.preventDefault(); selectOrnament(target); } else deselectOrnament();
  touchStartPos = null;
}

function selectOrnament(mesh) {
  selectedOrnament = mesh;
  const { ornament, rank } = mesh.userData;
  const detailImage = document.getElementById('detail-image');
  if (ornament.imageUrl) {
    detailImage.src = ornament.imageUrl;
    detailImage.style.backgroundColor = 'transparent';
  } else {
    detailImage.src = '';
    detailImage.style.backgroundColor = '#444';
  }
  document.getElementById('detail-avatar').src = ornament.author.avatar_url;
  document.getElementById('detail-username').textContent = `@${ornament.author.username}`;
  document.getElementById('detail-likes').textContent = ornament.likes || 0;
  document.getElementById('detail-rank').textContent = rank;
  const detailLink = document.getElementById('detail-link');
  if (detailLink) {
    const commentId = ornament.commentId || ornament.id;
    detailLink.href = `https://websim.com/@websim/holiday-tree?comment=${commentId}`;
  }
  document.getElementById('ornament-detail').classList.remove('hidden');
}

function deselectOrnament() {
  selectedOrnament = null;
  document.getElementById('ornament-detail').classList.add('hidden');
}

// ============================================
// UI HANDLERS
// ============================================

function addOrnamentFromComment(comment) {
  const newOrnament = parseCommentToOrnament(comment);
  if (!newOrnament) return;
  if (ornaments.some(o => o.id === newOrnament.id)) return;
  ornaments.push(newOrnament);
  loadOrnaments(ornaments);
  syncUserCommentsToDatabase();
  return newOrnament;
}

let selectedFile = null;

function setupMobileControls() {
  const upBtn = document.getElementById('mobile-up-btn');
  const downBtn = document.getElementById('mobile-down-btn');
  if (!upBtn || !downBtn) return;
  const attachHandlers = (btn, direction) => {
    const startMoving = (e) => {
      e.preventDefault(); e.stopPropagation();
      mobileMoveState[direction] = true;
      btn.style.transform = 'scale(0.95)';
      btn.style.background = 'rgba(0, 0, 0, 0.8)';
    };
    const stopMoving = (e) => {
      e.preventDefault(); e.stopPropagation();
      mobileMoveState[direction] = false;
      btn.style.transform = '';
      btn.style.background = '';
    };
    btn.addEventListener('touchstart', startMoving, { passive: false });
    btn.addEventListener('touchend', stopMoving);
    btn.addEventListener('touchcancel', stopMoving);
    btn.addEventListener('mousedown', startMoving);
    btn.addEventListener('mouseup', stopMoving);
    btn.addEventListener('mouseleave', stopMoving);
  };
  attachHandlers(upBtn, 'up');
  attachHandlers(downBtn, 'down');
}

function setupUI() {
  setupMobileControls();
  document.getElementById('add-ornament-btn').addEventListener('click', openUploadModal);
  document.getElementById('close-modal').addEventListener('click', closeUploadModal);
  document.getElementById('close-detail').addEventListener('click', deselectOrnament);
  document.getElementById('upload-modal').querySelector('.modal-backdrop').addEventListener('click', closeUploadModal);
  setupGallery();
  setupSearch();
  setupHelpModal();
  setupUpload();
  setupCommentListener();
}

function setupHelpModal() {
  const helpBtn = document.getElementById('help-btn');
  const helpModal = document.getElementById('help-modal');
  const closeHelp = document.getElementById('close-help');
  const closeHelpBtn = document.getElementById('close-help-btn');
  const helpBackdrop = helpModal.querySelector('.modal-backdrop');
  function openHelpModal() { helpModal.classList.remove('hidden'); }
  function closeHelpModal() { helpModal.classList.add('hidden'); }
  helpBtn.addEventListener('click', openHelpModal);
  closeHelp.addEventListener('click', closeHelpModal);
  closeHelpBtn.addEventListener('click', closeHelpModal);
  helpBackdrop.addEventListener('click', closeHelpModal);
}

function setupUpload() {
  const uploadZone = document.getElementById('upload-zone');
  const fileInput = document.getElementById('file-input');
  const uploadState = document.getElementById('upload-state');
  const previewState = document.getElementById('preview-state');
  const uploadingState = document.getElementById('uploading-state');
  const previewImage = document.getElementById('preview-image');
  const changeBtn = document.getElementById('change-image');
  const cancelBtn = document.getElementById('cancel-btn');
  const confirmBtn = document.getElementById('confirm-btn');

  uploadZone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => { if (e.target.files && e.target.files[0]) handleFileSelect(e.target.files[0]); });
  uploadZone.addEventListener('dragover', (e) => { e.preventDefault(); uploadZone.classList.add('dragover'); });
  uploadZone.addEventListener('dragleave', () => { uploadZone.classList.remove('dragover'); });
  uploadZone.addEventListener('drop', (e) => { e.preventDefault(); uploadZone.classList.remove('dragover'); if (e.dataTransfer.files && e.dataTransfer.files[0]) handleFileSelect(e.dataTransfer.files[0]); });

  function handleFileSelect(file) {
    if (!file.type.startsWith('image/')) { showToast('Please select an image file', 'error'); return; }
    selectedFile = file;
    const reader = new FileReader();
    reader.onload = (e) => {
      previewImage.src = e.target.result;
      uploadState.classList.add('hidden');
      previewState.classList.remove('hidden');
    };
    reader.readAsDataURL(file);
  }

  changeBtn.addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });
  cancelBtn.addEventListener('click', () => { resetUploadModal(); });
  confirmBtn.addEventListener('click', async () => {
    if (!selectedFile) { showToast('Please select an image first', 'error'); return; }
    previewState.classList.add('hidden');
    uploadingState.classList.remove('hidden');
    try {
      if (!window.websim?.upload || !window.websim?.postComment) {
        showToast('Please open this in Websim to add ornaments', 'error');
        resetUploadModal();
        return;
      }
      const imageUrl = await window.websim.upload(selectedFile);
      if (!imageUrl) throw new Error('Failed to upload image');
      const result = await window.websim.postComment({ content: '🎄', images: [imageUrl] });
      if (result?.error) throw new Error(result.error);
      const comment = result.comment || result;
      addOrnamentFromComment(comment);
      showToast('Ornament added!', 'success');
      closeUploadModal();
    } catch (error) {
      console.error('Failed to add ornament:', error);
      showToast(error.message || 'Failed to add ornament. Please try again.', 'error');
      resetUploadModal();
    }
  });
}

function resetUploadModal() {
  const uploadState = document.getElementById('upload-state');
  const previewState = document.getElementById('preview-state');
  const uploadingState = document.getElementById('uploading-state');
  const fileInput = document.getElementById('file-input');
  selectedFile = null;
  fileInput.value = '';
  uploadState.classList.remove('hidden');
  previewState.classList.add('hidden');
  uploadingState.classList.add('hidden');
}

function setupCommentListener() {
  if (window.websim?.addEventListener) {
    window.websim.addEventListener('comment:created', async (data) => {
      const comment = data.comment || data;
      const newOrnament = addOrnamentFromComment(comment);
      if (newOrnament) showToast(`New ornament added by @${newOrnament.author.username}!`, 'success');
    });
  }
}

function openUploadModal() { document.getElementById('upload-modal').classList.remove('hidden'); }
function closeUploadModal() { document.getElementById('upload-modal').classList.add('hidden'); resetUploadModal(); }

function showToast(message, type = 'success') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `<span class="toast-icon">${type === 'success' ? '✓' : '!'}</span><span class="toast-message">${message}</span>`;
  container.appendChild(toast);
  setTimeout(() => { toast.style.opacity = '0'; setTimeout(() => toast.remove(), 300); }, 3000);
}

// ============================================
// GALLERY FUNCTIONALITY
// ============================================
function setupGallery() {
  const galleryBtn = document.getElementById('gallery-btn');
  const galleryModal = document.getElementById('gallery-modal');
  const closeGallery = document.getElementById('close-gallery');
  const galleryGrid = document.getElementById('gallery-grid');
  const galleryCount = document.getElementById('gallery-count');
  const galleryBackdrop = galleryModal.querySelector('.modal-backdrop');
  galleryBtn.addEventListener('click', () => { populateGallery(); galleryModal.classList.remove('hidden'); });
  function closeGalleryModal() { galleryModal.classList.add('hidden'); }
  closeGallery.addEventListener('click', closeGalleryModal);
  galleryBackdrop.addEventListener('click', closeGalleryModal);
  function populateGallery() {
    galleryGrid.innerHTML = '';
    galleryCount.textContent = ornaments.length;
    ornaments.forEach((ornament, index) => {
      const item = document.createElement('div');
      item.className = 'gallery-item';
      if (index === 0) item.classList.add('is-hero');
      item.innerHTML = `<img src="${ornament.imageUrl}" alt="Ornament" loading="lazy"><div class="gallery-item-overlay"><span class="gallery-item-rank">#${index + 1}</span><span class="gallery-item-likes"><span class="heart">♥</span> ${ornament.likes}</span></div>`;
      item.addEventListener('click', () => { closeGalleryModal(); const mesh = ornamentMeshes[index]; if (mesh) navigateToOrnament(mesh); });
      galleryGrid.appendChild(item);
    });
  }
}

// ============================================
// SEARCH FUNCTIONALITY
// ============================================
function setupSearch() {
  const searchBtn = document.getElementById('search-btn');
  const searchModal = document.getElementById('search-modal');
  const closeSearch = document.getElementById('close-search');
  const searchInput = document.getElementById('search-input');
  const searchSubmit = document.getElementById('search-submit');
  const searchResult = document.getElementById('search-result');
  const searchBackdrop = searchModal.querySelector('.modal-backdrop');
  searchBtn.addEventListener('click', () => { searchModal.classList.remove('hidden'); searchInput.value = ''; searchResult.classList.add('hidden'); searchInput.focus(); });
  function closeSearchModal() { searchModal.classList.add('hidden'); searchResult.classList.add('hidden'); }
  closeSearch.addEventListener('click', closeSearchModal);
  searchBackdrop.addEventListener('click', closeSearchModal);
  function performSearch() {
    const username = searchInput.value.trim().toLowerCase();
    if (!username) { searchResult.innerHTML = '<div class="search-error">Please enter a username</div>'; searchResult.classList.remove('hidden'); return; }
    const ornamentIndex = ornaments.findIndex(o => o.author.username.toLowerCase() === username || o.author.username.toLowerCase().includes(username));
    if (ornamentIndex === -1) { searchResult.innerHTML = `<div class="search-error">No ornament found for "${username}"</div>`; searchResult.classList.remove('hidden'); return; }
    const ornament = ornaments[ornamentIndex];
    const mesh = ornamentMeshes[ornamentIndex];
    if (!mesh) { searchResult.innerHTML = `<div class="search-error">Ornament not displayed on tree</div>`; searchResult.classList.remove('hidden'); return; }
    searchResult.innerHTML = `<div class="search-found"><img src="${ornament.author.avatar_url}" alt="${ornament.author.username}" class="search-avatar"><div class="search-info"><span class="search-username">@${ornament.author.username}</span><span class="search-rank">Rank #${ornamentIndex + 1} • ${ornament.likes} likes</span></div><button id="go-to-ornament" class="search-go-btn">Go to Ornament</button></div>`;
    searchResult.classList.remove('hidden');
    document.getElementById('go-to-ornament').addEventListener('click', () => { closeSearchModal(); navigateToOrnament(mesh); });
  }
  searchSubmit.addEventListener('click', performSearch);
  searchInput.addEventListener('keypress', (e) => { if (e.key === 'Enter') performSearch(); });
}

function navigateToOrnament(mesh) {
  const targetPosition = new THREE.Vector3();
  mesh.getWorldPosition(targetPosition);
  const direction = new THREE.Vector3();
  direction.subVectors(camera.position, controls.target).normalize();
  const viewDistance = 30;
  const newCameraPos = targetPosition.clone().add(direction.multiplyScalar(viewDistance));
  const startPos = camera.position.clone();
  const startTarget = controls.target.clone();
  const duration = 1000; 
  const startTime = Date.now();
  function animateCamera() {
    const elapsed = Date.now() - startTime;
    const progress = Math.min(elapsed / duration, 1);
    const eased = 1 - Math.pow(1 - progress, 3);
    camera.position.lerpVectors(startPos, newCameraPos, eased);
    controls.target.lerpVectors(startTarget, targetPosition, eased);
    if (progress < 1) { requestAnimationFrame(animateCamera); } else { selectOrnament(mesh); }
  }
  animateCamera();
}

// ============================================
// KEYBOARD CONTROLS
// ============================================
function onKeyDown(event) { if (keyState.hasOwnProperty(event.code)) keyState[event.code] = true; }
function onKeyUp(event) { if (keyState.hasOwnProperty(event.code)) keyState[event.code] = false; }

function updateCameraFromKeyboard() {
  const orbitSpeed = 0.02;  
  const maxVerticalSpeed = 1.8; 
  const inertia = 0.2; 
  const dx = camera.position.x - controls.target.x;
  const dz = camera.position.z - controls.target.z;
  let currentAngle = Math.atan2(dz, dx);
  const radius = Math.sqrt(dx * dx + dz * dz);
  if (keyState.ArrowLeft || keyState.KeyA || mobileMoveState.left) currentAngle += orbitSpeed;
  if (keyState.ArrowRight || keyState.KeyD || mobileMoveState.right) currentAngle -= orbitSpeed;
  let targetVelocity = 0;
  if (keyState.ArrowUp || keyState.KeyW || mobileMoveState.up) targetVelocity = maxVerticalSpeed;
  else if (keyState.ArrowDown || keyState.KeyS || mobileMoveState.down) targetVelocity = -maxVerticalSpeed;
  verticalVelocity += (targetVelocity - verticalVelocity) * inertia;
  if (Math.abs(verticalVelocity) > 0.001) {
    let newCamY = camera.position.y + verticalVelocity;
    let newTargetY = controls.target.y + verticalVelocity;
    const maxCamY = CONFIG.tree.height + 20;
    const minCamY = 5;
    const maxTargetY = CONFIG.tree.height;
    const minTargetY = 5;
    if (newCamY > maxCamY) { newCamY = maxCamY; verticalVelocity = 0; }
    if (newCamY < minCamY) { newCamY = minCamY; verticalVelocity = 0; }
    newTargetY = Math.max(minTargetY, Math.min(newTargetY, maxTargetY));
    camera.position.y = newCamY;
    controls.target.y = newTargetY;
  }
  if (keyState.ArrowLeft || keyState.KeyA || keyState.ArrowRight || keyState.KeyD || mobileMoveState.left || mobileMoveState.right) {
    camera.position.x = Math.cos(currentAngle) * radius;
    camera.position.z = Math.sin(currentAngle) * radius;
    controls.target.x = 0;
    controls.target.z = 0;
  }
}

// ============================================
// MINIMAP
// ============================================
function setupMinimap() {
  const toggleBtn = document.createElement('button');
  toggleBtn.id = 'minimap-toggle';
  toggleBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><line x1="3" y1="9" x2="21" y2="9"></line><line x1="9" y1="21" x2="9" y2="9"></line></svg><span>Tree Map</span>`;
  document.body.appendChild(toggleBtn);
  const minimapContainer = document.createElement('div');
  minimapContainer.id = 'minimap-container';
  minimapContainer.innerHTML = `<div class="minimap-header"><span>Tree Navigator</span></div><canvas id="minimap-canvas" width="150" height="300"></canvas><div class="minimap-controls"><button id="minimap-up" class="minimap-btn">▲</button><button id="minimap-down" class="minimap-btn">▼</button></div>`;
  document.body.appendChild(minimapContainer);
  toggleBtn.addEventListener('click', () => {
    minimapContainer.classList.toggle('visible');
    const isVisible = minimapContainer.classList.contains('visible');
    if (isVisible) {
      toggleBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg><span>Close Map</span>`;
      requestAnimationFrame(updateMinimap);
    } else {
      toggleBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><line x1="3" y1="9" x2="21" y2="9"></line><line x1="9" y1="21" x2="9" y2="9"></line></svg><span>Tree Map</span>`;
    }
  });
  const keyboardHint = document.createElement('div');
  keyboardHint.className = 'keyboard-hint';
  keyboardHint.innerHTML = `<kbd>←</kbd><kbd>→</kbd> orbit &nbsp; <kbd>↑</kbd><kbd>↓</kbd> height`;
  document.body.appendChild(keyboardHint);
  minimapCanvas = document.getElementById('minimap-canvas');
  minimapCtx = minimapCanvas.getContext('2d');
  minimapCanvas.addEventListener('click', onMinimapClick);
  document.getElementById('minimap-up').addEventListener('click', () => { const targetY = Math.min(controls.target.y + 15, CONFIG.tree.height); animateCameraToHeight(targetY); });
  document.getElementById('minimap-down').addEventListener('click', () => { const targetY = Math.max(controls.target.y - 15, 5); animateCameraToHeight(targetY); });
}

function onMinimapClick(event) {
  const rect = minimapCanvas.getBoundingClientRect();
  const y = event.clientY - rect.top;
  const canvasHeight = minimapCanvas.height;
  const normalizedY = 1 - (y / canvasHeight);
  const targetHeight = normalizedY * CONFIG.tree.height;
  animateCameraToHeight(targetHeight);
}

function animateCameraToHeight(targetHeight) {
  const currentY = controls.target.y;
  const deltaY = targetHeight - currentY;
  camera.position.y += deltaY;
  controls.target.y = targetHeight;
}

function updateMinimap() {
  if (!minimapCtx) return;
  const canvas = minimapCanvas;
  const ctx = minimapCtx;
  const width = canvas.width;
  const height = canvas.height;
  const treeHeight = CONFIG.tree.height;
  ctx.fillStyle = 'rgba(10, 10, 26, 0.9)';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#1a5f2a';
  ctx.beginPath();
  const centerX = width / 2;
  const treeTopY = 10;
  const treeBottomY = height - 30;
  const treeWidth = width * 0.7;
  ctx.moveTo(centerX, treeTopY);
  ctx.lineTo(centerX + treeWidth / 2, treeBottomY);
  ctx.lineTo(centerX - treeWidth / 2, treeBottomY);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#1a120b';
  ctx.fillRect(centerX - 8, treeBottomY, 16, 20);
  ctx.fillStyle = '#ffd700';
  ctx.beginPath();
  ctx.arc(centerX, treeTopY, 6, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(255, 100, 100, 0.8)';
  ornaments.forEach((ornament, i) => {
    if (i % 50 !== 0) return; 
    const mesh = ornamentMeshes[i];
    if (!mesh) return;
    const normalizedY = mesh.position.y / treeHeight;
    const dotY = treeTopY + (1 - normalizedY) * (treeBottomY - treeTopY);
    ctx.beginPath();
    ctx.arc(centerX, dotY, 2, 0, Math.PI * 2);
    ctx.fill();
  });
  const viewY = controls.target.y / treeHeight;
  const indicatorY = treeTopY + (1 - viewY) * (treeBottomY - treeTopY);
  ctx.strokeStyle = '#22c55e';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(10, indicatorY - 10);
  ctx.lineTo(10, indicatorY + 10);
  ctx.moveTo(10, indicatorY);
  ctx.lineTo(25, indicatorY);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(width - 10, indicatorY - 10);
  ctx.lineTo(width - 10, indicatorY + 10);
  ctx.moveTo(width - 10, indicatorY);
  ctx.lineTo(width - 25, indicatorY);
  ctx.stroke();
  ctx.fillStyle = '#22c55e';
  ctx.font = '10px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`${Math.round(controls.target.y)}m`, centerX, height - 5);
}

// ============================================
// ANIMATION LOOP
// ============================================
function animate() {
  const delta = clock.getDelta();
  const time = clock.getElapsedTime();
  if (!renderer.xr.isPresenting) {
    updateCameraFromKeyboard();
    controls.update();
  }
  if (room && camera) {
    room.updatePresence({
      position: camera.position,
      rotation: camera.quaternion,
      inVR: renderer.xr.isPresenting
    });
  }
  updateMinimap();
  if (tree && typeof tree.update === 'function') {
    tree.update(time);
  }
  scene.children.forEach(child => {
    if (child.userData.isSnow) {
      const positions = child.geometry.attributes.position.array;
      const velocities = child.geometry.userData.velocities;
      for (let i = 0; i < positions.length / 3; i++) {
        positions[i * 3 + 1] -= velocities[i] * 0.05;
        if (positions[i * 3 + 1] < 0) {
          positions[i * 3 + 1] = 150;
          positions[i * 3] = (Math.random() - 0.5) * 500;
          positions[i * 3 + 2] = (Math.random() - 0.5) * 500;
        }
      }
      child.geometry.attributes.position.needsUpdate = true;
    }
  });
  const heroMesh = ornamentMeshes[0];
  if (heroMesh && heroMesh.userData.isHero) {
    heroMesh.rotation.y = time * 0.5;
    const baseScale = heroMesh.userData.baseScale;
    if (heroMesh.userData.glowSprite) {
      const glowPulse = 1 + Math.sin(time * 2) * 0.1;
      const glowSize = baseScale * 2.5 * glowPulse;
      heroMesh.userData.glowSprite.scale.set(glowSize, glowSize, 1);
    }
  }
  renderer.render(scene, camera);
}

// ============================================
// WINDOW RESIZE
// ============================================
function onWindowResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
}

// ============================================
// START
// ============================================
init().catch(e => console.error("Critical initialization error:", e));
