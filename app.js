import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import { XRControllerModelFactory } from 'three/addons/webxr/XRControllerModelFactory.js';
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
// WEBSIM API CONFIGURATION
// ============================================
// Get project ID - works both on Websim and in development
async function getProjectId() {
  // Method 1: Websim's injected data (preferred)
  if (window.__WEBSIM_DATA__?.project_id) {
    return window.__WEBSIM_DATA__.project_id;
  }

  // Method 2: Websim's API
  if (window.websim?.getCurrentProject) {
    try {
      const project = await window.websim.getCurrentProject();
      return project?.id || null;
    } catch (e) {
      console.log('websim.getCurrentProject() not available');
    }
  }

  // Method 3: Fallback for local development
  return window.WEBSIM_PROJECT_ID || null;
}

// ============================================
// STATE
// ============================================
let scene, camera, renderer, controls;
let tree, star;
let ornaments = [];
let ornamentMeshes = []; // Now stores only unique meshes (Hero + ImagePlanes)
let ornamentInstancedMeshes = []; // Keep track of hardware instanced meshes
let selectedOrnament = null;
let raycaster, mouse;
let isHovering = false;
let hoverOutline = null;
let currentHoverTarget = null;
let mouseDownPos = new THREE.Vector2();

// Multiplayer & VR State
let room;
let avatars = new Map(); // Store avatar meshes by client ID
let userGroup; // Group to hold camera for VR offset
let controllers = [];
let controllerGrips = [];

// Tree system state
let ornamentMountPoints = [];

// Texture loader and cache
const textureLoader = new THREE.TextureLoader();
const textureCache = new Map();
const avatarTextureCache = new Map();

// Shared geometries and materials for 3D ornaments
const ornamentSphereGeo = new THREE.SphereGeometry(0.5, 16, 12); // Reduced segments for performance
const ornamentGlassMat = new THREE.MeshStandardMaterial({
  color: 0xffffff,
  roughness: 0.1,
  metalness: 0.9,
  transparent: true,
  opacity: 0.35,
  side: THREE.FrontSide,
  depthWrite: false, // Important for inner object visibility
  envMapIntensity: 1.0,
});

const ornamentInnerGeo = new THREE.PlaneGeometry(0.75, 0.75); // Changed to Plane for better performance
const ornamentCapGeo = new THREE.CylinderGeometry(0.12, 0.12, 0.15, 8); // Reduced segments
const ornamentCapMat = new THREE.MeshStandardMaterial({
  color: 0xc0c0c0,
  roughness: 0.3,
  metalness: 0.8,
});
const ornamentHookRingGeo = new THREE.TorusGeometry(0.06, 0.02, 4, 8); // Reduced segments

// Tree textures
const pineTexture = textureLoader.load('./pinesnobg.png');
pineTexture.colorSpace = THREE.SRGBColorSpace;

// Keyboard state for arrow key movement
const keyState = {
  ArrowUp: false,
  ArrowDown: false,
  ArrowLeft: false,
  ArrowRight: false,
  KeyW: false,
  KeyS: false,
  KeyA: false,
  KeyD: false,
};

// Mobile movement state for hold-to-move
const mobileMoveState = {
  up: false,
  down: false
};

// Velocity state for smooth camera movement
let verticalVelocity = 0;

// Minimap state
let minimapCanvas, minimapCtx;
let minimapCamera;

// Clock
const clock = new THREE.Clock();

// ============================================
// WEBSIM API & DATA SYNC
// ============================================

// Extract image URLs from comment content (markdown format)
function extractImagesFromComment(content) {
  if (!content) return [];
  const imageRegex = /!\[.*?\]\((https?:\/\/[^\s)]+)\)/g;
  const matches = [];
  let match;
  while ((match = imageRegex.exec(content)) !== null) {
    matches.push(match[1]);
  }
  return matches;
}

// Count reactions (likes) on a comment
function countLikes(reactions) {
  if (!reactions || !Array.isArray(reactions)) return 0;
  return reactions.reduce((total, reaction) => {
    return total + (reaction.user_ids?.length || 0);
  }, 0);
}

// Helper: Convert raw comment to ornament object
function parseCommentToOrnament(comment) {
  if (!comment || comment.deleted) return null;
  
  const content = comment.raw_content || comment.content;
  const images = extractImagesFromComment(content);
  
  // Also check if content is just a URL
  if (images.length === 0 && content && content.match(/^https?:\/\/.*\.(png|jpg|jpeg|gif|webp)/i)) {
    images.push(content);
  }

  if (images.length === 0) return null;

  return {
    id: comment.id,
    imageUrl: images[0],
    author: {
      username: comment.author?.username || 'anonymous',
      avatar_url: comment.author?.avatar_url || comment.author?.profile_image || `https://api.dicebear.com/7.x/avataaars/svg?seed=${comment.author?.username || comment.id}`,
    },
    likes: comment.likes || countLikes(comment.reactions) || 0,
    createdAt: comment.created_at,
    commentId: comment.id,
  };
}

// 1. Fetch all 'user_ornaments' records from the database
// 2. Flatten them into a single list of ornaments
async function fetchOrnamentsFromDatabase() {
  try {
    const records = await room.collection('user_ornaments').getList();
    let allOrnaments = [];
    
    records.forEach(record => {
      if (record.ornaments && Array.isArray(record.ornaments)) {
        allOrnaments = allOrnaments.concat(record.ornaments);
      }
    });

    console.log(`Fetched ${allOrnaments.length} ornaments from database records.`);
    return allOrnaments;
  } catch (e) {
    console.error("Error fetching ornaments from DB:", e);
    return [];
  }
}

// 3. Fetch current user's comments and sync them to their single 'user_ornaments' record
async function syncUserCommentsToDatabase() {
  const currentUser = await window.websim.getCurrentUser();
  if (!currentUser) return; // Not logged in or guest

  try {
    // A. Fetch all comments by this user
    const projectId = await getProjectId();
    let myOrnaments = [];
    let hasMore = true;
    let cursor = null;

    while (hasMore) {
      let url = `/api/v1/projects/${projectId}/comments?first=50&sort_by=newest`;
      if (cursor) url += `&after=${cursor}`;
      
      const res = await fetch(url);
      const data = await res.json();
      const comments = data.comments?.data || [];
      const meta = data.comments?.meta || {};

      comments.forEach(c => {
        // Filter by author
        if (c.comment.author.id === currentUser.id) {
          const orn = parseCommentToOrnament(c.comment);
          if (orn) myOrnaments.push(orn);
        }
      });

      hasMore = meta.has_next_page;
      cursor = meta.end_cursor;
      if (comments.length === 0) hasMore = false;
    }

    // B. Fetch existing record for this user
    const records = await room.collection('user_ornaments').filter({ created_by_id: currentUser.id }).getList();
    
    // Sort logic for ornaments in JSON (e.g. by likes, or date)
    // Let's keep them sorted by likes descending, then date
    myOrnaments.sort((a, b) => b.likes - a.likes || new Date(b.createdAt) - new Date(a.createdAt));

    // C. Create or Update
    if (records.length === 0) {
      if (myOrnaments.length > 0) {
        await room.collection('user_ornaments').create({
          username: currentUser.username,
          ornaments: myOrnaments
        });
        console.log("Created DB record for user ornaments");
      }
    } else {
      const record = records[0];
      // Compare to see if update is needed (simple JSON stringify comparison)
      // Note: This might update often if likes change, which is good
      if (JSON.stringify(record.ornaments) !== JSON.stringify(myOrnaments)) {
        await room.collection('user_ornaments').update(record.id, {
          username: currentUser.username,
          ornaments: myOrnaments
        });
        console.log("Updated DB record for user ornaments");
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
  // WebsimSocket Init
  room = new WebsimSocket();
  await room.initialize();
  
  // Scene
  scene = new THREE.Scene();
  scene.background = new THREE.Color(CONFIG.colors.background);
  scene.fog = new THREE.Fog(CONFIG.colors.background, 200, 600);

  // Load Skybox - beautiful winter scene with northern lights
  textureLoader.load('./christmas_skybox.png', (texture) => {
    texture.mapping = THREE.EquirectangularReflectionMapping;
    texture.colorSpace = THREE.SRGBColorSpace;
    scene.background = texture;
    scene.environment = texture; // Enables reflections on materials
  });

  // Camera
  camera = new THREE.PerspectiveCamera(
    CONFIG.camera.fov,
    window.innerWidth / window.innerHeight,
    CONFIG.camera.near,
    CONFIG.camera.far
  );
  
  // User Group for VR
  userGroup = new THREE.Group();
  userGroup.position.set(
    CONFIG.camera.initialPosition.x,
    CONFIG.camera.initialPosition.y,
    CONFIG.camera.initialPosition.z
  );
  scene.add(userGroup);
  // Add camera to user group (it will be at 0,0,0 local)
  userGroup.add(camera);

  // Renderer
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false; 
  renderer.xr.enabled = true; // Enable VR
  document.getElementById('canvas-container').appendChild(renderer.domElement);

  // VR Button
  document.body.appendChild(VRButton.createButton(renderer));

  // Controls (Desktop)
  // Note: OrbitControls target needs to handle the userGroup offset logic if we mix them, 
  // but for simplicity, we'll keep OrbitControls controlling the camera directly for desktop,
  // and disable it when in VR.
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.05;
  controls.minDistance = 30;
  controls.maxDistance = 300;
  controls.maxPolarAngle = Math.PI / 2 + 0.3;
  controls.target.set(0, CONFIG.tree.height / 2, 0);
  
  // Adjust camera/controls for the userGroup setup
  // Since camera is in userGroup, OrbitControls needs to work on the CAMERA, but coordinates are local.
  // Actually, standard practice for dual support:
  // Desktop: Camera in Scene (or UserGroup at 0,0,0), OrbitControls moves camera.
  // VR: Camera in UserGroup, UserGroup moves player, Camera moves head.
  // Let's detach camera for desktop mode initial setup to keep existing behavior.
  scene.add(camera); 
  // We will re-parent in VR session start if needed, or just move UserGroup.
  // For now, let's just update UserGroup to match Camera for presence broadcasting.

  // Raycaster for click detection
  raycaster = new THREE.Raycaster();
  mouse = new THREE.Vector2();

  // Build scene
  createLights();
  createGround();
  
  // NEW TREE IMPLEMENTATION
  tree = new ChristmasTree(scene);
  const treeScale = 2.1;
  tree.group.scale.set(treeScale, treeScale, treeScale);
  tree.setTrunkDarkness(0.4);
  
  // Map tree mount points to world space for the ornament system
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

  // Multiplayer Setup
  setupMultiplayer();
  setupVRControllers();

  // DATA: Fetch from DB first (per prompt constraint)
  const ornamentData = await fetchOrnamentsFromDatabase();
  loadOrnaments(ornamentData);
  
  // DATA: Sync in background
  syncUserCommentsToDatabase().then(async () => {
    // Reload if sync changed anything
    const updatedData = await fetchOrnamentsFromDatabase();
    // Only reload if count changed to avoid stutter, or just do it
    if (updatedData.length !== ornamentData.length) {
      loadOrnaments(updatedData);
    }
  });

  // Event listeners
  window.addEventListener('resize', onWindowResize);
  renderer.domElement.addEventListener('mousedown', onCanvasMouseDown);
  renderer.domElement.addEventListener('click', onCanvasClick);
  renderer.domElement.addEventListener('mousemove', onCanvasMouseMove);

  // Touch events for mobile ornament selection
  renderer.domElement.addEventListener('touchstart', onCanvasTouchStart, { passive: true });
  renderer.domElement.addEventListener('touchmove', onCanvasTouchMove, { passive: true });
  renderer.domElement.addEventListener('touchend', onCanvasTouchEnd, { passive: false });

  // Keyboard event listeners for arrow key navigation
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  // Setup UI
  setupUI();
  createHoverOutline();
  setupMinimap();

  // Hide loading
  setTimeout(() => {
    document.getElementById('loading').classList.add('hidden');
    if (renderer.shadowMap.enabled) {
      renderer.shadowMap.needsUpdate = true;
    }
  }, 1500);

  // Use setAnimationLoop for VR compatibility
  renderer.setAnimationLoop(animate);
}

// ============================================
// MULTIPLAYER AVATARS
// ============================================
function setupMultiplayer() {
  room.subscribePresence((presence) => {
    // 1. Remove disconnected avatars
    for (const [id, avatarMesh] of avatars) {
      if (!presence[id]) {
        scene.remove(avatarMesh);
        avatars.delete(id);
      }
    }

    // 2. Update/Create avatars
    Object.keys(presence).forEach(id => {
      if (id === room.clientId) return; // Don't render self

      const data = presence[id];
      if (!data || !data.position) return;

      let avatar = avatars.get(id);

      if (!avatar) {
        // Create new avatar
        const peer = room.peers[id];
        avatar = createAvatar(peer);
        scene.add(avatar);
        avatars.set(id, avatar);
      }

      // Update position (LERP could be added for smoothness)
      avatar.position.copy(data.position);
      avatar.quaternion.copy(data.rotation);
      
      // Scale down if desktop user to not block view, scale normal if VR
      // Just keep them standard size
    });
  });
}

function createAvatar(peer) {
  const group = new THREE.Group();
  
  // Head
  const geometry = new THREE.SphereGeometry(2, 32, 32);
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
  const controllerModelFactory = new XRControllerModelFactory();

  // Controller 0
  const controller0 = renderer.xr.getController(0);
  controller0.addEventListener('selectstart', onSelectStart);
  controller0.addEventListener('selectend', onSelectEnd);
  userGroup.add(controller0);
  controllers.push(controller0);

  const controllerGrip0 = renderer.xr.getControllerGrip(0);
  controllerGrip0.add(controllerModelFactory.createControllerModel(controllerGrip0));
  userGroup.add(controllerGrip0);
  controllerGrips.push(controllerGrip0);

  // Controller 1
  const controller1 = renderer.xr.getController(1);
  controller1.addEventListener('selectstart', onSelectStart);
  controller1.addEventListener('selectend', onSelectEnd);
  userGroup.add(controller1);
  controllers.push(controller1);

  const controllerGrip1 = renderer.xr.getControllerGrip(1);
  controllerGrip1.add(controllerModelFactory.createControllerModel(controllerGrip1));
  userGroup.add(controllerGrip1);
  controllerGrips.push(controllerGrip1);

  // Add Ray visualizer
  const geometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)]);
  const line = new THREE.Line(geometry);
  line.name = 'line';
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
  
  // Simple interaction: if pointing at ornament, select it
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
  // Hemisphere light - realistic sky/ground gradient ambient
  // Night theme: Dark blue sky, slightly lighter snow reflection
  const hemiLight = new THREE.HemisphereLight(0x444488, 0x111122, 0.6);
  scene.add(hemiLight);

  // Main Key Light (Moonlight) - positioned high for better coverage
  const directional = new THREE.DirectionalLight(0xffffff, 1.2);
  directional.position.set(60, 180, 80);
  directional.castShadow = true;
  
  // Configure static shadow properties
  directional.shadow.mapSize.width = 2048;
  directional.shadow.mapSize.height = 2048;
  directional.shadow.camera.near = 0.5;
  directional.shadow.camera.far = 500;
  
  // Ensure shadow camera covers the whole large tree and surrounding decorations
  // Increased from 100 to 200 to ensure snowmen/mounds aren't clipped
  const d = 200;
  directional.shadow.camera.left = -d;
  directional.shadow.camera.right = d;
  directional.shadow.camera.top = d;
  directional.shadow.camera.bottom = -d;
  directional.shadow.bias = -0.0005;
  
  scene.add(directional);

  // Fill/Rim Light - Adds depth from the opposite side
  const rimLight = new THREE.DirectionalLight(0xAACCEE, 0.4);
  rimLight.position.set(-100, 50, -100);
  scene.add(rimLight);
  
  // Note: Point lights around tree removed as tree class manages its own lights, 
  // but we can keep external scene lights if desired. 
  // Removing old point light loop to match new look.
}

function createGround() {
  // Snow ground - 3x bigger again
  const groundGeometry = new THREE.CircleGeometry(250, 64);
  const groundMaterial = new THREE.MeshStandardMaterial({
    color: 0xf0f8ff,
    roughness: 0.9,
    metalness: 0,
  });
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
  const particleCount = 3000;
  const geometry = new THREE.BufferGeometry();
  const positions = [];
  const velocities = []; // Fall speed

  for (let i = 0; i < particleCount; i++) {
    // Random positions in a large box
    const x = (Math.random() - 0.5) * 500;
    const y = Math.random() * 250;
    const z = (Math.random() - 0.5) * 500;
    positions.push(x, y, z);
    
    // Random velocity
    velocities.push(2 + Math.random() * 3);
  }

  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.userData = { velocities: velocities }; // Store for animation loop

  // Create texture for snow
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
  const scale = 3; // Scale factor for our bigger tree

  // Helper to enable shadows for static objects
  function enableShadows(object) {
    object.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });
    return object;
  }

  // ========== PRESENTS ==========
  function createPresent(x, z, width, height, depth, color, ribbonColor) {
    const presentGroup = new THREE.Group();

    const boxGeometry = new THREE.BoxGeometry(width, height, depth);
    const boxMaterial = new THREE.MeshStandardMaterial({ color: color, roughness: 0.5 });
    const box = new THREE.Mesh(boxGeometry, boxMaterial);
    box.position.y = height / 2;
    box.castShadow = false;
    presentGroup.add(box);

    const ribbonMaterial = new THREE.MeshStandardMaterial({ color: ribbonColor, metalness: 0.3, roughness: 0.3 });
    const ribbon1 = new THREE.Mesh(new THREE.BoxGeometry(width + 0.02, 0.15 * scale, depth + 0.02), ribbonMaterial);
    ribbon1.position.y = height / 2;
    presentGroup.add(ribbon1);

    const ribbon2 = new THREE.Mesh(new THREE.BoxGeometry(0.15 * scale, height + 0.02, depth + 0.02), ribbonMaterial);
    ribbon2.position.y = height / 2;
    presentGroup.add(ribbon2);

    const bowGeometry = new THREE.TorusGeometry(0.25 * scale, 0.08 * scale, 8, 16);
    const bow1 = new THREE.Mesh(bowGeometry, ribbonMaterial);
    bow1.position.set(-0.2 * scale, height + 0.2 * scale, 0);
    bow1.rotation.y = Math.PI / 4;
    presentGroup.add(bow1);

    const bow2 = new THREE.Mesh(bowGeometry, ribbonMaterial);
    bow2.position.set(0.2 * scale, height + 0.2 * scale, 0);
    bow2.rotation.y = -Math.PI / 4;
    presentGroup.add(bow2);

    presentGroup.position.set(x, 0, z);
    presentGroup.rotation.y = Math.random() * Math.PI * 2;

    return enableShadows(presentGroup);
  }

  // Add presents around the tree base
  const presentRadius = CONFIG.tree.baseRadius + 8;
  scene.add(createPresent(-presentRadius * 0.8, presentRadius * 0.6, 5 * scale, 3 * scale, 4 * scale, 0xff0000, 0xffd700));
  scene.add(createPresent(presentRadius * 0.9, presentRadius * 0.5, 4 * scale, 4.5 * scale, 3.5 * scale, 0x0066ff, 0xffffff));
  scene.add(createPresent(-presentRadius * 0.3, presentRadius * 0.9, 3.5 * scale, 2.5 * scale, 3.5 * scale, 0x00aa00, 0xff0000));
  scene.add(createPresent(presentRadius * 0.5, presentRadius * 0.85, 4.5 * scale, 2 * scale, 4 * scale, 0xffd700, 0xff0000));
  scene.add(createPresent(-presentRadius * 0.6, presentRadius * 0.95, 3 * scale, 3.5 * scale, 3 * scale, 0xff00ff, 0xffd700));
  scene.add(createPresent(0, presentRadius, 4 * scale, 2.8 * scale, 3.2 * scale, 0x8800ff, 0x00ffff));
  scene.add(createPresent(presentRadius * 0.3, presentRadius * 0.75, 3.2 * scale, 4 * scale, 2.8 * scale, 0x00ffaa, 0xff4400));
  scene.add(createPresent(-presentRadius * 0.95, presentRadius * 0.35, 3.6 * scale, 3.2 * scale, 4.4 * scale, 0xff6600, 0xffffff));

  // ========== SNOWMEN ==========
  function createSnowman(x, z, rotation = 0) {
    const snowman = new THREE.Group();
    const snowMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8 });
    const s = scale * 0.8;

    const bottom = new THREE.Mesh(new THREE.SphereGeometry(1.2 * s, 32, 32), snowMat);
    bottom.position.y = 1.2 * s;
    snowman.add(bottom);

    const middle = new THREE.Mesh(new THREE.SphereGeometry(0.9 * s, 32, 32), snowMat);
    middle.position.y = 2.8 * s;
    snowman.add(middle);

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.65 * s, 32, 32), snowMat);
    head.position.y = 4 * s;
    snowman.add(head);

    // Hat
    const hatMat = new THREE.MeshStandardMaterial({ color: 0x111111 });
    const brim = new THREE.Mesh(new THREE.CylinderGeometry(0.7 * s, 0.7 * s, 0.1 * s, 32), hatMat);
    brim.position.y = 4.6 * s;
    snowman.add(brim);

    const hatTop = new THREE.Mesh(new THREE.CylinderGeometry(0.45 * s, 0.5 * s, 0.7 * s, 32), hatMat);
    hatTop.position.y = 5 * s;
    snowman.add(hatTop);

    // Carrot nose
    const nose = new THREE.Mesh(new THREE.ConeGeometry(0.1 * s, 0.5 * s, 12), new THREE.MeshStandardMaterial({ color: 0xff6600 }));
    nose.rotation.x = Math.PI / 2;
    nose.position.set(0, 4 * s, 0.7 * s);
    snowman.add(nose);

    // Eyes
    const eyeMat = new THREE.MeshStandardMaterial({ color: 0x111111 });
    const eye1 = new THREE.Mesh(new THREE.SphereGeometry(0.08 * s, 16, 16), eyeMat);
    eye1.position.set(-0.2 * s, 4.15 * s, 0.55 * s);
    snowman.add(eye1);
    const eye2 = new THREE.Mesh(new THREE.SphereGeometry(0.08 * s, 16, 16), eyeMat);
    eye2.position.set(0.2 * s, 4.15 * s, 0.55 * s);
    snowman.add(eye2);

    // Scarf
    const scarfMat = new THREE.MeshStandardMaterial({ color: 0xff0000 });
    const scarfRing = new THREE.Mesh(new THREE.TorusGeometry(0.5 * s, 0.12 * s, 8, 32), scarfMat);
    scarfRing.position.y = 3.4 * s;
    scarfRing.rotation.x = Math.PI / 2;
    snowman.add(scarfRing);

    // Stick arms
    const stickMat = new THREE.MeshStandardMaterial({ color: 0x4a3728 });
    const arm1 = new THREE.Mesh(new THREE.CylinderGeometry(0.04 * s, 0.06 * s, 1.5 * s, 8), stickMat);
    arm1.position.set(-1.1 * s, 2.8 * s, 0);
    arm1.rotation.z = Math.PI / 3;
    snowman.add(arm1);
    const arm2 = new THREE.Mesh(new THREE.CylinderGeometry(0.04 * s, 0.06 * s, 1.5 * s, 8), stickMat);
    arm2.position.set(1.1 * s, 2.8 * s, 0);
    arm2.rotation.z = -Math.PI / 3;
    snowman.add(arm2);

    snowman.position.set(x, 0, z);
    snowman.rotation.y = rotation;
    return enableShadows(snowman);
  }

  const decorRadius = CONFIG.tree.baseRadius + 50;
  scene.add(createSnowman(-decorRadius * 0.9, decorRadius * 0.4, 0.5));
  scene.add(createSnowman(decorRadius * 0.95, decorRadius * 0.25, -0.8));

  // ========== CANDY CANES ==========
  function createCandyCane(x, z, rotation = 0, caneScale = 1) {
    const caneGroup = new THREE.Group();
    const s = scale * caneScale;

    // Create candy cane path
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 2 * s, 0),
      new THREE.Vector3(0, 2.8 * s, 0),
      new THREE.Vector3(0.2 * s, 3.2 * s, 0),
      new THREE.Vector3(0.5 * s, 3.3 * s, 0),
      new THREE.Vector3(0.8 * s, 3.2 * s, 0),
    ]);

    const tubeGeo = new THREE.TubeGeometry(curve, 50, 0.12 * s, 16, false);

    // Create striped material using vertex colors
    const colors = [];
    const posAttr = tubeGeo.attributes.position;
    for (let i = 0; i < posAttr.count; i++) {
      const y = posAttr.getY(i);
      const stripe = Math.sin(y * 8 / s) > 0;
      if (stripe) {
        colors.push(1, 0, 0);
      } else {
        colors.push(1, 1, 1);
      }
    }
    tubeGeo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));

    const caneMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.3, metalness: 0.1 });
    const cane = new THREE.Mesh(tubeGeo, caneMat);
    caneGroup.add(cane);

    caneGroup.position.set(x, 0, z);
    caneGroup.rotation.y = rotation;

    return enableShadows(caneGroup);
  }

  scene.add(createCandyCane(-decorRadius * 0.6, decorRadius * 0.6, 0.3, 0.8));
  scene.add(createCandyCane(decorRadius * 0.65, decorRadius * 0.5, -0.5, 0.9));
  scene.add(createCandyCane(-decorRadius * 0.4, decorRadius * 0.7, 0.8, 0.7));
  scene.add(createCandyCane(decorRadius * 0.5, decorRadius * 0.65, 1.2, 0.75));

  // ========== REINDEER ==========
  function createReindeer(x, z, rotation = 0) {
    const reindeer = new THREE.Group();
    const furMat = new THREE.MeshStandardMaterial({ color: 0x8b4513, roughness: 0.9 });
    const noseMat = new THREE.MeshStandardMaterial({ color: 0xff0000, emissive: 0xff0000, emissiveIntensity: 0.3 });
    const s = scale * 1.2;

    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.6 * s, 0.5 * s, 2 * s, 12), furMat);
    body.rotation.z = Math.PI / 2;
    body.position.y = 1.5 * s;
    reindeer.add(body);

    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.25 * s, 0.3 * s, 0.8 * s, 8), furMat);
    neck.position.set(0.8 * s, 2 * s, 0);
    neck.rotation.z = -0.5;
    reindeer.add(neck);

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.4 * s, 16, 16), furMat);
    head.position.set(1.2 * s, 2.4 * s, 0);
    head.scale.x = 1.3;
    reindeer.add(head);

    const snout = new THREE.Mesh(new THREE.CylinderGeometry(0.15 * s, 0.2 * s, 0.5 * s, 8), furMat);
    snout.rotation.z = Math.PI / 2;
    snout.position.set(1.7 * s, 2.3 * s, 0);
    reindeer.add(snout);

    // Red nose!
    const nose = new THREE.Mesh(new THREE.SphereGeometry(0.12 * s, 12, 12), noseMat);
    nose.position.set(2 * s, 2.3 * s, 0);
    reindeer.add(nose);

    // Antlers
    const antlerMat = new THREE.MeshStandardMaterial({ color: 0x4a3728 });
    for (let side of [-1, 1]) {
      const mainBeam = new THREE.Mesh(new THREE.CylinderGeometry(0.04 * s, 0.06 * s, 0.8 * s, 6), antlerMat);
      mainBeam.rotation.z = side * 0.4;
      mainBeam.position.set(1 * s, 3.1 * s, side * 0.2 * s);
      reindeer.add(mainBeam);
    }

    // Legs
    const legGeo = new THREE.CylinderGeometry(0.08 * s, 0.1 * s, 1 * s, 8);
    [[-0.6 * s, 0.5 * s, 0.25 * s], [-0.6 * s, 0.5 * s, -0.25 * s], [0.6 * s, 0.5 * s, 0.25 * s], [0.6 * s, 0.5 * s, -0.25 * s]].forEach(pos => {
      const leg = new THREE.Mesh(legGeo, furMat);
      leg.position.set(...pos);
      reindeer.add(leg);
    });

    reindeer.position.set(x, 0, z);
    reindeer.rotation.y = rotation;
    return enableShadows(reindeer);
  }

  scene.add(createReindeer(-decorRadius * 0.8, -decorRadius * 0.4, 0.8));
  scene.add(createReindeer(decorRadius * 0.85, -decorRadius * 0.3, -0.6));
  scene.add(createReindeer(-decorRadius * 1.1, 0, 0.3));

  // ========== GINGERBREAD HOUSES ==========
  function createGingerbreadHouse(x, z) {
    const house = new THREE.Group();
    const s = scale;

    const gingerMat = new THREE.MeshStandardMaterial({ color: 0x8b4513, roughness: 0.8 });
    const icingMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5 });
    const candyMat1 = new THREE.MeshStandardMaterial({ color: 0xff0000 });
    const candyMat2 = new THREE.MeshStandardMaterial({ color: 0x00ff00 });

    const body = new THREE.Mesh(new THREE.BoxGeometry(3 * s, 2 * s, 2.5 * s), gingerMat);
    body.position.y = 1 * s;
    house.add(body);

    const roofGeo = new THREE.BoxGeometry(3.4 * s, 0.2 * s, 2 * s);
    const roof1 = new THREE.Mesh(roofGeo, gingerMat);
    roof1.position.set(0, 2.5 * s, -0.5 * s);
    roof1.rotation.x = 0.5;
    house.add(roof1);
    const roof2 = new THREE.Mesh(roofGeo, gingerMat);
    roof2.position.set(0, 2.5 * s, 0.5 * s);
    roof2.rotation.x = -0.5;
    house.add(roof2);

    // Icing on roof
    for (let i = 0; i < 8; i++) {
      const icing = new THREE.Mesh(new THREE.SphereGeometry(0.12 * s, 8, 8), icingMat);
      icing.position.set(-1.5 * s + i * 0.43 * s, 2.15 * s, 1.35 * s);
      house.add(icing);
    }

    // Door
    const door = new THREE.Mesh(new THREE.BoxGeometry(0.6 * s, 1 * s, 0.1 * s), new THREE.MeshStandardMaterial({ color: 0x654321 }));
    door.position.set(0, 0.5 * s, 1.3 * s);
    house.add(door);

    // Candy decorations
    for (let i = 0; i < 6; i++) {
      const candy = new THREE.Mesh(new THREE.SphereGeometry(0.12 * s, 8, 8), i % 2 === 0 ? candyMat1 : candyMat2);
      candy.position.set(-1.2 * s + i * 0.5 * s, 0.2 * s, 1.3 * s);
      house.add(candy);
    }

    house.position.set(x, 0, z);
    return enableShadows(house);
  }

  scene.add(createGingerbreadHouse(decorRadius * 0.9, decorRadius * 0.6));
  scene.add(createGingerbreadHouse(-decorRadius, decorRadius * 0.5));

  // ========== NUTCRACKER SOLDIERS ==========
  function createNutcracker(x, z, rotation = 0) {
    const nutcracker = new THREE.Group();
    const s = scale * 1.1;

    const baseMat = new THREE.MeshStandardMaterial({ color: 0x111111 });
    const legMat = new THREE.MeshStandardMaterial({ color: 0x000080 });
    const bodyMat = new THREE.MeshStandardMaterial({ color: 0xcc0000 });
    const goldMat = new THREE.MeshStandardMaterial({ color: 0xffd700, metalness: 0.8 });
    const headMat = new THREE.MeshStandardMaterial({ color: 0xffdbac });

    const base = new THREE.Mesh(new THREE.BoxGeometry(0.8 * s, 0.3 * s, 0.5 * s), baseMat);
    base.position.y = 0.15 * s;
    nutcracker.add(base);

    const legGeo = new THREE.BoxGeometry(0.3 * s, 1 * s, 0.35 * s);
    const leg1 = new THREE.Mesh(legGeo, legMat);
    leg1.position.set(-0.2 * s, 0.8 * s, 0);
    nutcracker.add(leg1);
    const leg2 = new THREE.Mesh(legGeo, legMat);
    leg2.position.set(0.2 * s, 0.8 * s, 0);
    nutcracker.add(leg2);

    const body = new THREE.Mesh(new THREE.BoxGeometry(0.7 * s, 1.2 * s, 0.45 * s), bodyMat);
    body.position.y = 1.9 * s;
    nutcracker.add(body);

    // Gold buttons
    for (let i = 0; i < 3; i++) {
      const button = new THREE.Mesh(new THREE.SphereGeometry(0.06 * s, 8, 8), goldMat);
      button.position.set(-0.15 * s, 1.5 * s + i * 0.3 * s, 0.25 * s);
      nutcracker.add(button);
    }

    const belt = new THREE.Mesh(new THREE.BoxGeometry(0.75 * s, 0.15 * s, 0.5 * s), goldMat);
    belt.position.y = 1.4 * s;
    nutcracker.add(belt);

    const head = new THREE.Mesh(new THREE.BoxGeometry(0.55 * s, 0.7 * s, 0.45 * s), headMat);
    head.position.y = 2.85 * s;
    nutcracker.add(head);

    // Hat
    const hatBase = new THREE.Mesh(new THREE.CylinderGeometry(0.35 * s, 0.38 * s, 0.15 * s, 16), baseMat);
    hatBase.position.y = 3.25 * s;
    nutcracker.add(hatBase);

    const hatTop = new THREE.Mesh(new THREE.CylinderGeometry(0.28 * s, 0.32 * s, 0.6 * s, 16), bodyMat);
    hatTop.position.y = 3.55 * s;
    nutcracker.add(hatTop);

    nutcracker.position.set(x, 0, z);
    nutcracker.rotation.y = rotation;
    return enableShadows(nutcracker);
  }

  scene.add(createNutcracker(-decorRadius * 0.55, -decorRadius * 0.1, 0.3));
  scene.add(createNutcracker(decorRadius * 0.55, -decorRadius * 0.1, -0.3));

  // ========== SNOW MOUNDS ==========
  function createSnowMound(x, z, scaleX = 1, scaleZ = 1) {
    const moundMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 });
    const mound = new THREE.Mesh(new THREE.SphereGeometry(4 * scale, 16, 16), moundMat);
    mound.scale.set(scaleX, 0.3, scaleZ);
    mound.position.set(x, 0.5, z);
    return enableShadows(mound);
  }

  scene.add(createSnowMound(-decorRadius * 1.2, decorRadius * 0.75, 1.5, 1.2));
  scene.add(createSnowMound(decorRadius * 1.2, decorRadius * 0.6, 1.3, 1.4));
  scene.add(createSnowMound(-decorRadius * 1.4, -decorRadius * 0.25, 1.8, 1));
  scene.add(createSnowMound(decorRadius * 1.4, -decorRadius * 0.4, 1.2, 1.6));
}

// ============================================
// ORNAMENT SYSTEM
// ============================================
function loadOrnaments(ornamentData) {
  // Clear existing ornaments and instanced meshes
  if (tree && tree.group) {
    ornamentMeshes.forEach(mesh => tree.group.remove(mesh));
    ornamentInstancedMeshes.forEach(mesh => tree.group.remove(mesh));
  }
  ornamentMeshes = [];
  ornamentInstancedMeshes = [];
  ornaments = ornamentData;

  // Get tree scale to adjust positions and scales
  const treeScale = tree ? tree.group.scale.x : 1;
  const invScale = 1 / treeScale;

  // Reserve slot 0 for tree topper (hero), rest use mount points
  const maxOrnaments = Math.min(ornaments.length, ornamentMountPoints.length + 1);

  const { height } = CONFIG.tree;
  const { topSize, bottomSize, heroSize } = CONFIG.ornaments;

  // Matrices for instanced parts
  const sphereMatrices = [];
  const capMatrices = [];
  const ringMatrices = [];
  const stringMatrices = [];
  const hookMatrices = [];
  
  // Lookup for picking
  const instanceToOrnamentIndex = [];

  const dummy = new THREE.Object3D();

  // Create ornament meshes
  for (let index = 0; index < maxOrnaments; index++) {
    const ornament = ornaments[index];
    const isHero = index === 0;

    let position;
    let size;

    if (isHero) {
      // Hero ornament (#1) is the TREE TOPPER
      position = new THREE.Vector3(0, height + 3, 0); // Lowered slightly
      size = heroSize * 1.2; // Toned down size
      
      // Create separate Hero Object (Full Group)
      const heroGroup = createHeroOrnament(ornament, size);
      const localPos = position.clone().divideScalar(treeScale);
      heroGroup.position.copy(localPos);
      heroGroup.scale.multiplyScalar(invScale);
      
      ornamentMeshes.push(heroGroup);
      tree.group.add(heroGroup);
      continue; // Skip instancing for hero
    } 

    // Regular Ornaments
    const mountPoint = ornamentMountPoints[index - 1];
    if (!mountPoint) continue;

    const normalizedY = mountPoint.y / height;
    size = bottomSize + normalizedY * (topSize - bottomSize);
    
    // World position of mount point
    position = new THREE.Vector3(mountPoint.x, mountPoint.y, mountPoint.z);
    
    // Local position in tree space
    const localPos = position.clone().divideScalar(treeScale);
    
    // Rotation: Look away from trunk
    dummy.position.copy(localPos);
    dummy.lookAt(localPos.x * 2, localPos.y, localPos.z * 2);
    const rotation = dummy.rotation.clone();

    // 1. Calculate Bulb Instances (Sphere, Cap, Ring)
    dummy.scale.set(size * invScale, size * invScale, size * invScale);
    dummy.updateMatrix();
    sphereMatrices.push(dummy.matrix.clone());
    
    // Map this instance to the ornament index
    instanceToOrnamentIndex.push(index);

    // Cap (relative to bulb center)
    const capDummy = new THREE.Object3D();
    capDummy.position.copy(localPos);
    capDummy.rotation.copy(rotation);
    // Move up by (0.45 * size) in local Y of the ornament
    capDummy.translateY(0.45 * size * invScale); 
    capDummy.scale.set(size * invScale, size * invScale, size * invScale);
    capDummy.updateMatrix();
    capMatrices.push(capDummy.matrix.clone());

    // Ring
    const ringDummy = new THREE.Object3D();
    ringDummy.position.copy(localPos);
    ringDummy.rotation.copy(rotation);
    ringDummy.translateY(0.58 * size * invScale);
    ringDummy.rotateY(Math.PI / 2); // Correct orientation
    ringDummy.scale.set(size * invScale, size * invScale, size * invScale);
    ringDummy.updateMatrix();
    ringMatrices.push(ringDummy.matrix.clone());

    // 2. Create Unique Image Mesh (Cannot instance easily due to unique textures)
    const imageMesh = createOrnamentImage(ornament, size * invScale);
    imageMesh.position.copy(localPos);
    imageMesh.rotation.copy(rotation);
    // No extra scale needed here, passed to creation function
    
    tree.group.add(imageMesh);
    ornamentMeshes.push(imageMesh);


    // 3. Hardware (String + Hook)
    // String length calculation
    const stringLength = 0.5 + size * 0.2 + Math.random() * 0.2;
    
    // String Instance
    dummy.position.copy(localPos);
    dummy.rotation.set(0,0,0); // Reset rotation for string (vertical)
    // Offset y: start at top of bulb (size/2 scaled) + half string length
    dummy.position.y += (size / 2 + stringLength / 2) * invScale;
    dummy.scale.set(invScale, stringLength * invScale, invScale);
    dummy.updateMatrix();
    stringMatrices.push(dummy.matrix.clone());

    // Hook Instance
    dummy.position.copy(localPos);
    dummy.position.y += (size / 2 + stringLength) * invScale;
    dummy.rotation.set(Math.PI / 2, 0, 0); // Rotate torus flat
    dummy.scale.set(invScale, invScale, invScale);
    dummy.updateMatrix();
    hookMatrices.push(dummy.matrix.clone());
  }

  // Create InstancedMeshes
  function createInstanced(geo, mat, matrices, castShadow = false) {
    if (matrices.length === 0) return;
    const mesh = new THREE.InstancedMesh(geo, mat, matrices.length);
    matrices.forEach((m, i) => mesh.setMatrixAt(i, m));
    mesh.instanceMatrix.needsUpdate = true;
    if (castShadow) mesh.castShadow = true;
    // mesh.receiveShadow = true; // Self-shadowing can look weird on glass
    tree.group.add(mesh);
    ornamentInstancedMeshes.push(mesh);
    return mesh;
  }

  // Glass Spheres
  const spheres = createInstanced(ornamentSphereGeo, ornamentGlassMat, sphereMatrices, true);
  if (spheres) {
    spheres.userData = { isGlass: true, instanceMap: instanceToOrnamentIndex };
  }

  // Caps
  createInstanced(ornamentCapGeo, ornamentCapMat, capMatrices, true);
  
  // Rings
  createInstanced(ornamentHookRingGeo, ornamentCapMat, ringMatrices);

  // Strings
  const stringGeo = new THREE.CylinderGeometry(0.015, 0.015, 1, 3); // Reduced segments
  const stringMat = new THREE.MeshBasicMaterial({ color: 0xcccccc });
  const strings = createInstanced(stringGeo, stringMat, stringMatrices);
  if (strings) strings.raycast = () => {};

  // Hooks
  const hookGeo = new THREE.TorusGeometry(0.04, 0.01, 3, 6, Math.PI); // Reduced segments
  const hookMat = new THREE.MeshBasicMaterial({ color: 0xaaaaaa });
  const hooks = createInstanced(hookGeo, hookMat, hookMatrices);
  if (hooks) hooks.raycast = () => {};

  console.log(`Loaded ${maxOrnaments} ornaments (highly optimized)`);
}

function getOrCreateTexture(imageUrl) {
  // Use texture cache for performance with 1000+ ornaments
  if (textureCache.has(imageUrl)) {
    return textureCache.get(imageUrl);
  }

  // Create texture immediately so it can be used, but load image async
  const texture = new THREE.Texture();
  const loader = new THREE.ImageLoader();
  loader.crossOrigin = 'anonymous';

  loader.load(
    imageUrl,
    (image) => {
      // Create canvas for resizing and rounded corners
      const OPTIMIZED_SIZE = 256;
      let width = image.width;
      let height = image.height;
      const aspect = width / height;

      // Calculate new dimensions (cover 256x256 roughly)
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

      // Draw rounded corners
      const radius = Math.min(width, height) * 0.15; // 15% radius
      ctx.beginPath();
      // Draw rounded rect path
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
      
      // Clip and draw image
      ctx.save();
      ctx.clip();
      ctx.drawImage(image, 0, 0, width, height);
      ctx.restore();

      // Add a subtle border
      ctx.strokeStyle = 'rgba(255, 215, 0, 0.5)'; // Gold tint
      ctx.lineWidth = width * 0.02;
      ctx.stroke();

      texture.image = canvas;
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.needsUpdate = true;
      // Store aspect ratio in userData for mesh scaling
      texture.userData = { aspect: aspect };
    },
    undefined,
    (error) => {
      console.warn('Failed to load ornament texture:', imageUrl);
    }
  );

  textureCache.set(imageUrl, texture);
  return texture;
}

function createOrnamentImage(ornament, scale) {
  let texture;
  let aspect = 1.0;

  if (ornament.imageUrl) {
    texture = getOrCreateTexture(ornament.imageUrl);
    // Attempt to read cached aspect, default to 1
    aspect = texture.userData?.aspect || 1.0;
  } 

  // Use generic texture if none
  if (!texture) {
    // Fallback logic could be here, but we usually filter empty ones
    // Just create invisible plane if fails
    return new THREE.Mesh(ornamentInnerGeo, new THREE.MeshBasicMaterial({ visible: false }));
  }

  const imageMat = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    side: THREE.DoubleSide,
    alphaTest: 0.1, // Better performance than depth sorting transparency
  });

  const mesh = new THREE.Mesh(ornamentInnerGeo, imageMat);
  
  // Scale plane to fit inside sphere (radius 0.5)
  // Max dimension 0.9 to stay inside
  if (aspect > 1) {
     mesh.scale.set(1, 1 / aspect, 1);
  } else {
     mesh.scale.set(aspect, 1, 1);
  }
  
  // Apply the global scale passed in (which includes tree inverse scale)
  mesh.scale.multiplyScalar(scale);

  mesh.userData = {
    ornament,
    isOrnamentImage: true,
    isOrnament: true // Allow picking
  };

  return mesh;
}

function createHeroOrnament(ornament, size) {
  const group = new THREE.Group();
  
  // 1. The Image Panes (Double-sided glass pane effect)
  // Front face
  const frontMesh = createOrnamentImage(ornament, 1.0); 
  if (frontMesh.material) {
    frontMesh.material = frontMesh.material.clone();
    frontMesh.material.side = THREE.FrontSide;
    frontMesh.material.opacity = 1.0; 
  }
  frontMesh.userData.isOrnament = false; // Disable direct picking, let bubble to group
  frontMesh.castShadow = true;
  group.add(frontMesh);

  // Back face (rotated 180 to be readable from behind without mirroring)
  const backMesh = frontMesh.clone();
  backMesh.rotation.y = Math.PI;
  group.add(backMesh);

  // 2. Hero Effects - Toned down
  const heroLight = new THREE.PointLight(0xffd700, 1.2, 15); // Reduced intensity
  group.add(heroLight);
  
  // Add outer glow sprite - Toned down
  const glowCanvas = document.createElement('canvas');
  glowCanvas.width = 64; // Smaller texture
  glowCanvas.height = 64;
  const glowCtx = glowCanvas.getContext('2d');
  const gradient = glowCtx.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, 'rgba(255, 215, 0, 0.4)'); // Reduced opacity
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
  glowSprite.scale.set(2.8, 2.8, 2.8); // Reduced scale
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
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  
  // Soft white glow for brightness boost instead of outline
  const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, 'rgba(255, 255, 255, 0.25)');
  gradient.addColorStop(0.5, 'rgba(255, 255, 255, 0.1)');
  gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
  
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 64, 64);

  const texture = new THREE.CanvasTexture(canvas);
  const material = new THREE.SpriteMaterial({ 
    map: texture, 
    transparent: true,
    opacity: 1,
    depthTest: false,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
  
  hoverOutline = new THREE.Sprite(material);
  hoverOutline.visible = false;
  hoverOutline.renderOrder = 999;
}

function updateHoverVisuals(target) {
  if (currentHoverTarget === target) return;

  // Cleanup old
  if (currentHoverTarget && hoverOutline) {
    hoverOutline.visible = false;
    if (hoverOutline.parent) hoverOutline.parent.remove(hoverOutline);
  }

  currentHoverTarget = target;

  // Setup new
  if (target && hoverOutline) {
    // If target is InstancedMesh, we need to handle position differently
    // Current hoverOutline implementation relies on parenting
    // For now, simpler: only show hover outline on Hero or Image Planes
    // InstancedMesh hover effect is complex without shaders.
    // We'll attach to the Image Plane instead, which matches the bulb position.
    
    // If we hit the glass (instanced), we redirect to the image plane in picking logic
    // So target here should be the image plane or hero group
    
    target.add(hoverOutline);
    hoverOutline.visible = true;
    hoverOutline.position.set(0, 0, 0); 
    
    // Scale adjustment
    const relativeScale = 1.3;
    // If hero (Group), scale is relative to group scale
    // If image mesh, scale is relative to image mesh scale
    hoverOutline.scale.set(relativeScale, relativeScale, 1);
  }
}

function onCanvasMouseDown(event) {
  mouseDownPos.set(event.clientX, event.clientY);
}

function getRaycastTarget() {
  if (!tree || !tree.group) return null;

  // 1. Intersect Hero and Image Planes (Mesh/Group)
  const explicitIntersects = raycaster.intersectObjects(ornamentMeshes, true);
  
  // 2. Intersect Instanced Spheres
  let glassIntersects = [];
  const glassMesh = ornamentInstancedMeshes.find(m => m.userData.isGlass);
  if (glassMesh) {
    glassIntersects = raycaster.intersectObject(glassMesh);
  }

  // Combine and sort
  const allIntersects = [...explicitIntersects, ...glassIntersects];
  allIntersects.sort((a, b) => a.distance - b.distance);
  
  for (const hit of allIntersects) {
    // Case A: Instanced Mesh Hit
    if (hit.object.userData.isGlass) {
      const instanceId = hit.instanceId;
      const ornamentIndex = hit.object.userData.instanceMap[instanceId];
      // Find the corresponding image mesh to return as the target
      // Note: ornamentIndex matches index in 'ornaments' array
      // But 'ornamentMeshes' array contains [Hero, Image1, Image2...]
      // So ornament index i corresponds to ornamentMeshes[i] roughly? 
      // Not exactly if filtering happened.
      
      // Let's search ornamentMeshes for the matching ornament ID
      const ornament = ornaments[ornamentIndex];
      const targetMesh = ornamentMeshes.find(m => m.userData.ornament === ornament);
      if (targetMesh) return targetMesh;
    }

    // Case B: Hero or Image Plane Hit
    let target = hit.object;
    while (target && !target.userData.isOrnament && target !== tree.group) {
      target = target.parent;
    }

    if (target && target.userData.isOrnament) {
       // Ignore hero glow sprite
       if (target.userData.glowSprite === hit.object) continue;
       return target;
    }
  }

  return null;
}

function onCanvasClick(event) {
  // Prevent click if user dragged the camera (moved mouse > 5px)
  const dx = event.clientX - mouseDownPos.x;
  const dy = event.clientY - mouseDownPos.y;
  if (Math.sqrt(dx * dx + dy * dy) > 5) return;

  updateMousePosition(event);
  raycaster.setFromCamera(mouse, camera);
  
  const target = getRaycastTarget();

  if (target) {
    selectOrnament(target);
  } else {
    deselectOrnament();
  }
}

function onCanvasMouseMove(event) {
  updateMousePosition(event);
  raycaster.setFromCamera(mouse, camera);
  
  const target = getRaycastTarget();
  updateHoverVisuals(target);

  if (target) {
    if (!isHovering) {
      isHovering = true;
      document.body.style.cursor = 'pointer';
    }
  } else {
    if (isHovering) {
      isHovering = false;
      document.body.style.cursor = 'grab';
    }
  }
}

function updateMousePosition(event) {
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
}

// Track touch movement to distinguish taps from drags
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
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
      touchMoved = true;
    }
  }
}

function onCanvasTouchEnd(event) {
  // Ignore if it was a drag gesture (orbiting the camera)
  if (touchMoved) {
    touchStartPos = null;
    return;
  }

  // Get touch position from changedTouches (touchend doesn't have touches)
  if (event.changedTouches.length === 0) return;

  const touch = event.changedTouches[0];
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((touch.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((touch.clientY - rect.top) / rect.height) * 2 + 1;

  raycaster.setFromCamera(mouse, camera);
  
  const target = getRaycastTarget();

  if (target) {
    // Prevent default to avoid triggering click event too
    event.preventDefault();
    selectOrnament(target);
  } else {
    deselectOrnament();
  }

  touchStartPos = null;
}

function selectOrnament(mesh) {
  selectedOrnament = mesh;
  const { ornament, rank } = mesh.userData;

  // Update detail panel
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

  // Update vote link
  const detailLink = document.getElementById('detail-link');
  if (detailLink) {
    const commentId = ornament.commentId || ornament.id;
    // Use the specific project URL as requested
    detailLink.href = `https://websim.com/@websim/holiday-tree?comment=${commentId}`;
  }

  // Show panel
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
  // Since we now rely on DB sync, this visual update is just for immediate feedback
  // The actual persistence happens via syncUserCommentsToDatabase()
  
  const newOrnament = parseCommentToOrnament(comment);
  if (!newOrnament) return;

  // Check duplicates
  if (ornaments.some(o => o.id === newOrnament.id)) return;

  // Add to local array and reload
  ornaments.push(newOrnament);
  loadOrnaments(ornaments);
  
  // Trigger DB sync for the user who posted
  syncUserCommentsToDatabase();
  
  return newOrnament;
}

// Store selected file for upload
let selectedFile = null;

function setupMobileControls() {
  const upBtn = document.getElementById('mobile-up-btn');
  const downBtn = document.getElementById('mobile-down-btn');
  
  if (!upBtn || !downBtn) return;
  
  // Helper to attach start/stop handlers
  const attachHandlers = (btn, direction) => {
    const startMoving = (e) => {
      e.preventDefault(); // Prevent ghost clicks / text selection
      e.stopPropagation();
      mobileMoveState[direction] = true;
      // Visual feedback
      btn.style.transform = 'scale(0.95)';
      btn.style.background = 'rgba(0, 0, 0, 0.8)';
    };

    const stopMoving = (e) => {
      e.preventDefault();
      e.stopPropagation();
      mobileMoveState[direction] = false;
      // Reset visual feedback
      btn.style.transform = '';
      btn.style.background = '';
    };

    // Touch events
    btn.addEventListener('touchstart', startMoving, { passive: false });
    btn.addEventListener('touchend', stopMoving);
    btn.addEventListener('touchcancel', stopMoving);

    // Mouse events (for testing on desktop with mobile view)
    btn.addEventListener('mousedown', startMoving);
    btn.addEventListener('mouseup', stopMoving);
    btn.addEventListener('mouseleave', stopMoving);
  };

  attachHandlers(upBtn, 'up');
  attachHandlers(downBtn, 'down');
}

function setupUI() {
  // Setup mobile controls
  setupMobileControls();

  // Add ornament button
  document.getElementById('add-ornament-btn').addEventListener('click', openUploadModal);

  // Close buttons
  document.getElementById('close-modal').addEventListener('click', closeUploadModal);
  document.getElementById('close-detail').addEventListener('click', deselectOrnament);

  // Modal backdrop click - only for upload modal
  document.getElementById('upload-modal').querySelector('.modal-backdrop').addEventListener('click', closeUploadModal);

  // Gallery functionality
  setupGallery();

  // Search functionality
  setupSearch();

  // Help modal
  setupHelpModal();

  // Upload functionality
  setupUpload();

  // Listen for new comments in real-time
  setupCommentListener();
}

// ============================================
// HELP MODAL
// ============================================
function setupHelpModal() {
  const helpBtn = document.getElementById('help-btn');
  const helpModal = document.getElementById('help-modal');
  const closeHelp = document.getElementById('close-help');
  const closeHelpBtn = document.getElementById('close-help-btn');
  const helpBackdrop = helpModal.querySelector('.modal-backdrop');

  function openHelpModal() {
    helpModal.classList.remove('hidden');
  }

  function closeHelpModal() {
    helpModal.classList.add('hidden');
  }

  helpBtn.addEventListener('click', openHelpModal);
  closeHelp.addEventListener('click', closeHelpModal);
  closeHelpBtn.addEventListener('click', closeHelpModal);
  helpBackdrop.addEventListener('click', closeHelpModal);
}

// ============================================
// UPLOAD FUNCTIONALITY
// ============================================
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

  // Click to browse
  uploadZone.addEventListener('click', () => fileInput.click());

  // File input change
  fileInput.addEventListener('change', (e) => {
    if (e.target.files && e.target.files[0]) {
      handleFileSelect(e.target.files[0]);
    }
  });

  // Drag and drop
  uploadZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    uploadZone.classList.add('dragover');
  });

  uploadZone.addEventListener('dragleave', () => {
    uploadZone.classList.remove('dragover');
  });

  uploadZone.addEventListener('drop', (e) => {
    e.preventDefault();
    uploadZone.classList.remove('dragover');
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleFileSelect(e.dataTransfer.files[0]);
    }
  });

  // Handle file selection
  function handleFileSelect(file) {
    if (!file.type.startsWith('image/')) {
      showToast('Please select an image file', 'error');
      return;
    }

    selectedFile = file;

    // Show preview
    const reader = new FileReader();
    reader.onload = (e) => {
      previewImage.src = e.target.result;
      uploadState.classList.add('hidden');
      previewState.classList.remove('hidden');
    };
    reader.readAsDataURL(file);
  }

  // Change image button
  changeBtn.addEventListener('click', () => {
    fileInput.value = '';
    fileInput.click();
  });

  // Cancel button
  cancelBtn.addEventListener('click', () => {
    resetUploadModal();
  });

  // Confirm button - upload and post comment
  confirmBtn.addEventListener('click', async () => {
    if (!selectedFile) {
      showToast('Please select an image first', 'error');
      return;
    }

    // Show uploading state
    previewState.classList.add('hidden');
    uploadingState.classList.remove('hidden');

    try {
      // Check if websim API is available
      if (!window.websim?.upload || !window.websim?.postComment) {
        showToast('Please open this in Websim to add ornaments', 'error');
        resetUploadModal();
        return;
      }

      // Upload the image to get a URL
      const imageUrl = await window.websim.upload(selectedFile);

      if (!imageUrl) {
        throw new Error('Failed to upload image');
      }

      // Post as a comment
      const result = await window.websim.postComment({
        content: '🎄',
        images: [imageUrl]
      });

      if (result?.error) {
        throw new Error(result.error);
      }

      // Success! Manually add the ornament immediately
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

// ============================================
// REAL-TIME COMMENT LISTENER
// ============================================
function setupCommentListener() {
  // Listen for new comments in real-time
  if (window.websim?.addEventListener) {
    window.websim.addEventListener('comment:created', async (data) => {
      console.log('New comment received:', data);
      const comment = data.comment || data;
      const newOrnament = addOrnamentFromComment(comment);
      
      if (newOrnament) {
        showToast(`New ornament added by @${newOrnament.author.username}!`, 'success');
      }
    });

    console.log('Real-time comment listener set up');
  }
}

function openUploadModal() {
  document.getElementById('upload-modal').classList.remove('hidden');
}

function closeUploadModal() {
  document.getElementById('upload-modal').classList.add('hidden');
  resetUploadModal();
}



function showToast(message, type = 'success') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `
    <span class="toast-icon">${type === 'success' ? '✓' : '!'}</span>
    <span class="toast-message">${message}</span>
  `;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    setTimeout(() => toast.remove(), 300);
  }, 3000);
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

  // Open gallery modal
  galleryBtn.addEventListener('click', () => {
    populateGallery();
    galleryModal.classList.remove('hidden');
  });

  // Close gallery modal
  function closeGalleryModal() {
    galleryModal.classList.add('hidden');
  }

  closeGallery.addEventListener('click', closeGalleryModal);
  galleryBackdrop.addEventListener('click', closeGalleryModal);

  // Populate gallery with ornaments
  function populateGallery() {
    galleryGrid.innerHTML = '';
    galleryCount.textContent = ornaments.length;

    ornaments.forEach((ornament, index) => {
      const item = document.createElement('div');
      item.className = 'gallery-item';
      if (index === 0) item.classList.add('is-hero');

      item.innerHTML = `
        <img src="${ornament.imageUrl}" alt="Ornament by ${ornament.author.username}" loading="lazy">
        <div class="gallery-item-overlay">
          <span class="gallery-item-rank">#${index + 1}</span>
          <span class="gallery-item-likes"><span class="heart">♥</span> ${ornament.likes}</span>
        </div>
      `;

      // Click to navigate to ornament on tree
      item.addEventListener('click', () => {
        closeGalleryModal();
        const mesh = ornamentMeshes[index];
        if (mesh) {
          navigateToOrnament(mesh);
        }
      });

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

  // Open search modal
  searchBtn.addEventListener('click', () => {
    searchModal.classList.remove('hidden');
    searchInput.value = '';
    searchResult.classList.add('hidden');
    searchInput.focus();
  });

  // Close search modal
  function closeSearchModal() {
    searchModal.classList.add('hidden');
    searchResult.classList.add('hidden');
  }

  closeSearch.addEventListener('click', closeSearchModal);
  searchBackdrop.addEventListener('click', closeSearchModal);

  // Handle search submission
  function performSearch() {
    const username = searchInput.value.trim().toLowerCase();
    if (!username) {
      searchResult.innerHTML = '<div class="search-error">Please enter a username</div>';
      searchResult.classList.remove('hidden');
      return;
    }

    // Find ornament by username
    const ornamentIndex = ornaments.findIndex(o =>
      o.author.username.toLowerCase() === username ||
      o.author.username.toLowerCase().includes(username)
    );

    if (ornamentIndex === -1) {
      searchResult.innerHTML = `<div class="search-error">No ornament found for "${username}"</div>`;
      searchResult.classList.remove('hidden');
      return;
    }

    const ornament = ornaments[ornamentIndex];
    const mesh = ornamentMeshes[ornamentIndex];

    if (!mesh) {
      searchResult.innerHTML = `<div class="search-error">Ornament not displayed on tree</div>`;
      searchResult.classList.remove('hidden');
      return;
    }

    // Show result
    searchResult.innerHTML = `
      <div class="search-found">
        <img src="${ornament.author.avatar_url}" alt="${ornament.author.username}" class="search-avatar">
        <div class="search-info">
          <span class="search-username">@${ornament.author.username}</span>
          <span class="search-rank">Rank #${ornamentIndex + 1} • ${ornament.likes} likes</span>
        </div>
        <button id="go-to-ornament" class="search-go-btn">Go to Ornament</button>
      </div>
    `;
    searchResult.classList.remove('hidden');

    // Add click handler to navigate to ornament
    document.getElementById('go-to-ornament').addEventListener('click', () => {
      closeSearchModal();
      navigateToOrnament(mesh);
    });
  }

  searchSubmit.addEventListener('click', performSearch);
  searchInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
      performSearch();
    }
  });
}

function navigateToOrnament(mesh) {
  // Smoothly move camera to look at the ornament
  const targetPosition = new THREE.Vector3();
  mesh.getWorldPosition(targetPosition);

  // Calculate camera position - offset from ornament
  const direction = new THREE.Vector3();
  direction.subVectors(camera.position, controls.target).normalize();

  // Position camera at a nice viewing distance from the ornament
  const viewDistance = 30;
  const newCameraPos = targetPosition.clone().add(direction.multiplyScalar(viewDistance));

  // Animate camera movement
  const startPos = camera.position.clone();
  const startTarget = controls.target.clone();
  const duration = 1000; // 1 second
  const startTime = Date.now();

  function animateCamera() {
    const elapsed = Date.now() - startTime;
    const progress = Math.min(elapsed / duration, 1);

    // Ease out cubic
    const eased = 1 - Math.pow(1 - progress, 3);

    // Interpolate camera position
    camera.position.lerpVectors(startPos, newCameraPos, eased);

    // Interpolate target
    controls.target.lerpVectors(startTarget, targetPosition, eased);

    if (progress < 1) {
      requestAnimationFrame(animateCamera);
    } else {
      // Select the ornament when animation completes
      selectOrnament(mesh);
    }
  }

  animateCamera();
}

// ============================================
// KEYBOARD CONTROLS
// ============================================
function onKeyDown(event) {
  if (keyState.hasOwnProperty(event.code)) {
    keyState[event.code] = true;
  }
}

function onKeyUp(event) {
  if (keyState.hasOwnProperty(event.code)) {
    keyState[event.code] = false;
  }
}

function updateCameraFromKeyboard() {
  const orbitSpeed = 0.02;  // Rotation speed
  const maxVerticalSpeed = 1.8; // Reduced speed (was 3.0)
  const inertia = 0.2; // Inertia factor (lower = smoother/slower response)

  // Get current orbit angle and radius
  const dx = camera.position.x - controls.target.x;
  const dz = camera.position.z - controls.target.z;
  let currentAngle = Math.atan2(dz, dx);
  const radius = Math.sqrt(dx * dx + dz * dz);

  // Left/Right = orbit around tree center
  if (keyState.ArrowLeft || keyState.KeyA || mobileMoveState.left) {
    currentAngle += orbitSpeed;
  }
  if (keyState.ArrowRight || keyState.KeyD || mobileMoveState.right) {
    currentAngle -= orbitSpeed;
  }

  // Determine target vertical velocity
  let targetVelocity = 0;
  if (keyState.ArrowUp || keyState.KeyW || mobileMoveState.up) {
    targetVelocity = maxVerticalSpeed;
  } else if (keyState.ArrowDown || keyState.KeyS || mobileMoveState.down) {
    targetVelocity = -maxVerticalSpeed;
  }

  // Apply inertia
  verticalVelocity += (targetVelocity - verticalVelocity) * inertia;

  // Apply vertical movement
  if (Math.abs(verticalVelocity) > 0.001) {
    let newCamY = camera.position.y + verticalVelocity;
    let newTargetY = controls.target.y + verticalVelocity;

    // Bounds
    const maxCamY = CONFIG.tree.height + 20;
    const minCamY = 5;
    const maxTargetY = CONFIG.tree.height;
    const minTargetY = 5;

    // Clamp and kill velocity at edges
    if (newCamY > maxCamY) { newCamY = maxCamY; verticalVelocity = 0; }
    if (newCamY < minCamY) { newCamY = minCamY; verticalVelocity = 0; }
    
    // Clamp target similarly
    newTargetY = Math.max(minTargetY, Math.min(newTargetY, maxTargetY));

    camera.position.y = newCamY;
    controls.target.y = newTargetY;
  }

  // Update camera position to orbit around tree center (0, target.y, 0)
  // Check if angle changed to update X/Z
  if (keyState.ArrowLeft || keyState.KeyA || keyState.ArrowRight || keyState.KeyD || mobileMoveState.left || mobileMoveState.right) {
    camera.position.x = Math.cos(currentAngle) * radius;
    camera.position.z = Math.sin(currentAngle) * radius;
    // Keep target at tree center at current height
    controls.target.x = 0;
    controls.target.z = 0;
  }
}

// ============================================
// MINIMAP
// ============================================
function setupMinimap() {
  // Create toggle button
  const toggleBtn = document.createElement('button');
  toggleBtn.id = 'minimap-toggle';
  toggleBtn.innerHTML = `
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
      <line x1="3" y1="9" x2="21" y2="9"></line>
      <line x1="9" y1="21" x2="9" y2="9"></line>
    </svg>
    <span>Tree Map</span>
  `;
  document.body.appendChild(toggleBtn);

  // Create minimap container
  const minimapContainer = document.createElement('div');
  minimapContainer.id = 'minimap-container';
  minimapContainer.innerHTML = `
    <div class="minimap-header">
      <span>Tree Navigator</span>
    </div>
    <canvas id="minimap-canvas" width="150" height="300"></canvas>
    <div class="minimap-controls">
      <button id="minimap-up" class="minimap-btn">▲</button>
      <button id="minimap-down" class="minimap-btn">▼</button>
    </div>
  `;
  document.body.appendChild(minimapContainer);

  // Toggle functionality
  toggleBtn.addEventListener('click', () => {
    minimapContainer.classList.toggle('visible');
    const isVisible = minimapContainer.classList.contains('visible');
    
    if (isVisible) {
      toggleBtn.innerHTML = `
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <line x1="18" y1="6" x2="6" y2="18"></line>
          <line x1="6" y1="6" x2="18" y2="18"></line>
        </svg>
        <span>Close Map</span>
      `;
      // Update minimap immediately when shown
      requestAnimationFrame(updateMinimap);
    } else {
      toggleBtn.innerHTML = `
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
          <line x1="3" y1="9" x2="21" y2="9"></line>
          <line x1="9" y1="21" x2="9" y2="9"></line>
        </svg>
        <span>Tree Map</span>
      `;
    }
  });

  // Create keyboard hint
  const keyboardHint = document.createElement('div');
  keyboardHint.className = 'keyboard-hint';
  keyboardHint.innerHTML = `
    <kbd>←</kbd><kbd>→</kbd> orbit &nbsp; <kbd>↑</kbd><kbd>↓</kbd> height
  `;
  document.body.appendChild(keyboardHint);



  // Get canvas context
  minimapCanvas = document.getElementById('minimap-canvas');
  minimapCtx = minimapCanvas.getContext('2d');

  // Add click handler for minimap navigation
  minimapCanvas.addEventListener('click', onMinimapClick);

  // Button handlers for up/down navigation
  document.getElementById('minimap-up').addEventListener('click', () => {
    const targetY = Math.min(controls.target.y + 15, CONFIG.tree.height);
    animateCameraToHeight(targetY);
  });

  document.getElementById('minimap-down').addEventListener('click', () => {
    const targetY = Math.max(controls.target.y - 15, 5);
    animateCameraToHeight(targetY);
  });

}

function onMinimapClick(event) {
  const rect = minimapCanvas.getBoundingClientRect();
  const y = event.clientY - rect.top;
  const canvasHeight = minimapCanvas.height;

  // Convert click position to tree height (inverted - top of canvas = top of tree)
  const normalizedY = 1 - (y / canvasHeight);
  const targetHeight = normalizedY * CONFIG.tree.height;

  animateCameraToHeight(targetHeight);
}

function animateCameraToHeight(targetHeight) {
  // Smoothly move camera and target to new height
  const currentY = controls.target.y;
  const deltaY = targetHeight - currentY;

  // Update both camera and target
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

  // Clear canvas
  ctx.fillStyle = 'rgba(10, 10, 26, 0.9)';
  ctx.fillRect(0, 0, width, height);

  // Draw tree silhouette
  ctx.fillStyle = '#1a5f2a';
  ctx.beginPath();
  const centerX = width / 2;
  const treeTopY = 10;
  const treeBottomY = height - 30;
  const treeWidth = width * 0.7;

  // Triangle tree shape
  ctx.moveTo(centerX, treeTopY);
  ctx.lineTo(centerX + treeWidth / 2, treeBottomY);
  ctx.lineTo(centerX - treeWidth / 2, treeBottomY);
  ctx.closePath();
  ctx.fill();

  // Draw trunk
  ctx.fillStyle = '#1a120b';
  ctx.fillRect(centerX - 8, treeBottomY, 16, 20);

  // Draw star
  ctx.fillStyle = '#ffd700';
  ctx.beginPath();
  ctx.arc(centerX, treeTopY, 6, 0, Math.PI * 2);
  ctx.fill();

  // Draw ornament dots on minimap (sample every 50th ornament)
  ctx.fillStyle = 'rgba(255, 100, 100, 0.8)';
  ornaments.forEach((ornament, i) => {
    if (i % 50 !== 0) return; // Only draw every 50th

    const mesh = ornamentMeshes[i];
    if (!mesh) return;

    const normalizedY = mesh.position.y / treeHeight;
    const dotY = treeTopY + (1 - normalizedY) * (treeBottomY - treeTopY);

    ctx.beginPath();
    ctx.arc(centerX, dotY, 2, 0, Math.PI * 2);
    ctx.fill();
  });

  // Draw current view indicator (camera position on tree)
  const viewY = controls.target.y / treeHeight;
  const indicatorY = treeTopY + (1 - viewY) * (treeBottomY - treeTopY);

  // Draw view bracket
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

  // Draw height label
  ctx.fillStyle = '#22c55e';
  ctx.font = '10px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`${Math.round(controls.target.y)}m`, centerX, height - 5);
}

// ============================================
// ANIMATION LOOP
// ============================================
function animate() {
  // VR requires loop via setAnimationLoop, no manual requestAnimationFrame
  
  const delta = clock.getDelta();
  const time = clock.getElapsedTime();

  if (renderer.xr.isPresenting) {
    // VR Mode Logic
    // Update userGroup based on thumbstick inputs if we wanted movement
    // For now, static VR view
  } else {
    // Desktop Mode Logic
    updateCameraFromKeyboard();
    controls.update();
  }

  // Broadcast Presence
  if (room && camera) {
    room.updatePresence({
      position: camera.position,
      rotation: camera.quaternion,
      inVR: renderer.xr.isPresenting
    });
  }

  // Update minimap
  updateMinimap();

  // Update new tree
  if (tree && typeof tree.update === 'function') {
    tree.update(time);
  }

  // Animate snow
  scene.children.forEach(child => {
    if (child.userData.isSnow) {
      const positions = child.geometry.attributes.position.array;
      const velocities = child.geometry.userData.velocities;

      for (let i = 0; i < positions.length / 3; i++) {
        positions[i * 3 + 1] -= velocities[i] * 0.05;

        // Reset to top when below ground (adjusted for bigger scene)
        if (positions[i * 3 + 1] < 0) {
          positions[i * 3 + 1] = 150;
          positions[i * 3] = (Math.random() - 0.5) * 500;
          positions[i * 3 + 2] = (Math.random() - 0.5) * 500;
        }
      }

      child.geometry.attributes.position.needsUpdate = true;
    }
  });

  // Only animate the hero ornament (glow pulse)
  // Regular ornaments now move rigidly with the tree's sway (parented to tree.group)
  const heroMesh = ornamentMeshes[0];
  if (heroMesh && heroMesh.userData.isHero) {
    // Rotate the top ornament continuously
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
init();
