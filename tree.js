import * as THREE from 'three';

export class ChristmasTree {
    constructor(scene, options = {}) {
        this.scene = scene;
        this.group = new THREE.Group();
        this.scene.add(this.group);

        this.treeParams = { 
            height: options.height || 50, 
            baseRadius: options.baseRadius || 18 
        };

        // Wind uniforms shared across materials
        this.windUniforms = { time: { value: 0 } };

        this.textureLoader = new THREE.TextureLoader();
        this.pineTexture = this.textureLoader.load('./pinesnobg.png');
        this.pineTexture.colorSpace = THREE.SRGBColorSpace;

        this.coreTexture = this.pineTexture;
        this.coreTexture.wrapS = THREE.RepeatWrapping;
        this.coreTexture.wrapT = THREE.RepeatWrapping;

        this.buildTree();
        this.buildInnerCore();
        this.addLights();
    }

    buildTree() {
        const trunkHeight = this.treeParams.height;
        const points = [];
        points.push(new THREE.Vector2(3.0, 0));
        points.push(new THREE.Vector2(2.2, trunkHeight * 0.7)); 
        points.push(new THREE.Vector2(0.5, trunkHeight));
        points.push(new THREE.Vector2(0.0, trunkHeight)); 

        const trunkGeo = new THREE.LatheGeometry(points, 12);
        this.trunkBaseColor = new THREE.Color(0x5c4033);
        this.trunkMat = new THREE.MeshStandardMaterial({ color: this.trunkBaseColor, roughness: 1.0 });
        const trunk = new THREE.Mesh(trunkGeo, this.trunkMat);
        trunk.castShadow = true;
        trunk.receiveShadow = true;
        this.group.add(trunk);
        this.trunk = trunk;

        this.treeGeometry = { height: trunkHeight };

        const bl = 1.0; 
        const bw = 1.0; 
        const hw = bw / 2;

        const geometry = new THREE.BufferGeometry();
        const vertices = [
            -hw, 0, 0,   hw, 0, 0,   -hw, bl, 0,   hw, bl, 0,
             0, 0, -hw,  0, 0, hw,   0, bl, -hw,   0, bl, hw
        ];
        const indices = [0, 1, 2, 2, 1, 3, 4, 5, 6, 6, 5, 7];
        const uvs = [0,0, 0,1, 1,0, 1,1, 0,0, 0,1, 1,0, 1,1];

        geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
        geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
        geometry.setIndex(indices);
        geometry.computeVertexNormals();

        const branchMat = new THREE.MeshStandardMaterial({ 
            map: this.pineTexture,
            color: 0xffffff, 
            roughness: 0.8,
            metalness: 0.1,
            side: THREE.DoubleSide,
            alphaTest: 0.5,
            transparent: false
        });

        branchMat.onBeforeCompile = (shader) => {
            shader.uniforms.time = this.windUniforms.time;
            shader.vertexShader = `
                uniform float time;
                ${shader.vertexShader}
            `;
            shader.vertexShader = shader.vertexShader.replace(
                '#include <begin_vertex>',
                `
                #include <begin_vertex>
                float windSpeed = 1.5;
                float windStrength = 0.1; 
                float bendRatio = position.y; 
                float angle = time * windSpeed + position.x * 5.0 + position.z * 5.0;
                float flutter = sin(angle) * windStrength * bendRatio * bendRatio;
                transformed.x += flutter;
                transformed.z += flutter * 0.5;
                `
            );
        };

        // Reduced count for performance and crash prevention
        const branchCount = 4500; 
        this.branches = new THREE.InstancedMesh(geometry, branchMat, branchCount);
        this.branches.castShadow = true;
        this.branches.receiveShadow = true;
        
        this.branches.customDepthMaterial = new THREE.MeshDepthMaterial({
            depthPacking: THREE.RGBADepthPacking,
            map: this.pineTexture,
            alphaTest: 0.5
        });

        this.ornamentMountPoints = [];
        const dummy = new THREE.Object3D();
        const _color = new THREE.Color();
        const goldenAngle = Math.PI * (3 - Math.sqrt(5));

        for (let i = 0; i < branchCount; i++) {
            const linearT = i / branchCount;
            const y = Math.pow(linearT, 0.9) * (trunkHeight - 3) + 2; 
            const maxBaseRadius = this.treeParams.baseRadius;
            const radiusAtHeight = maxBaseRadius * (1 - linearT) * 0.9;
            const theta = i * goldenAngle;
            const depth = 0.5 + Math.pow(Math.random(), 0.5) * 0.5;
            const r = radiusAtHeight * depth;

            const x = Math.cos(theta) * r;
            const z = Math.sin(theta) * r;

            dummy.position.set(x, y, z);
            dummy.lookAt(x * 2, y, z * 2); 

            const angleTop = Math.PI / 3.5;
            const angleBottom = Math.PI / 1.9;
            const baseAngle = angleBottom + (angleTop - angleBottom) * linearT;
            const variation = (Math.random() - 0.5) * 0.8;
            
            dummy.rotateX(baseAngle + variation);
            dummy.rotateY(Math.random() * Math.PI);

            const sizeMod = (1 - linearT * 0.7) * 4.0;
            const length = sizeMod * (0.8 + Math.random() * 0.4);
            const width = length * 0.5;

            dummy.scale.set(width, length, width);
            dummy.updateMatrix();
            this.branches.setMatrixAt(i, dummy.matrix);

            const brightness = 0.5 + depth * 0.5;
            _color.setHSL(0.35, 0.4, 0.1 + brightness * 0.4);
            this.branches.setColorAt(i, _color);

            const mountProbability = 0.25 + Math.pow(1.0 - linearT, 1.5) * 0.5;

            if (depth > 0.8 && Math.random() < mountProbability) {
                let branchPos = 1.0;
                let droop = 1.5;

                if (linearT > 0.8) {
                    branchPos = 0.95; 
                    droop = 0.8; 
                } else if (linearT < 0.4) {
                    branchPos = 0.70; 
                } else {
                    branchPos = 0.85;
                }

                const tipLocal = new THREE.Vector3(0, branchPos, 0);
                tipLocal.applyMatrix4(dummy.matrix);
                tipLocal.y -= droop; 
                this.ornamentMountPoints.push(tipLocal);
            }
        }

        this.branches.instanceMatrix.needsUpdate = true;
        if (this.branches.instanceColor) this.branches.instanceColor.needsUpdate = true;
        this.group.add(this.branches);
    }

    buildInnerCore() {
        const bl = 1.0; 
        const bw = 1.0; 
        const hw = bw / 2;

        const geometry = new THREE.BufferGeometry();
        const vertices = [
            -hw, 0, 0,   hw, 0, 0,   -hw, bl, 0,   hw, bl, 0,
             0, 0, -hw,  0, 0, hw,   0, bl, -hw,   0, bl, hw
        ];
        const indices = [0, 1, 2, 2, 1, 3, 4, 5, 6, 6, 5, 7];
        const uvs = [0,0, 1,0, 0,1, 1,1, 0,0, 1,0, 0,1, 1,1];

        geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
        geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
        geometry.setIndex(indices);
        geometry.computeVertexNormals();

        this.coreBaseColor = new THREE.Color(0x427A46);
        this.coreMat = new THREE.MeshStandardMaterial({ 
            map: this.coreTexture,
            color: this.coreBaseColor,
            roughness: 1.0,
            side: THREE.DoubleSide,
            alphaTest: 0.5
        });

        this.coreMat.onBeforeCompile = (shader) => {
            shader.uniforms.time = this.windUniforms.time;
            shader.vertexShader = `
                uniform float time;
                ${shader.vertexShader}
            `;
            shader.vertexShader = shader.vertexShader.replace(
                '#include <begin_vertex>',
                `
                #include <begin_vertex>
                float windSpeed = 1.2;
                float windStrength = 0.075;
                float bendRatio = position.y; 
                float angle = time * windSpeed + position.x * 3.0 + position.z * 3.0;
                float flutter = sin(angle) * windStrength * bendRatio * bendRatio;
                transformed.x += flutter;
                transformed.z += flutter * 0.5;
                `
            );
        };

        const count = 2000; // Reduced count
        const mesh = new THREE.InstancedMesh(geometry, this.coreMat, count);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        this.core = mesh;
        
        mesh.customDepthMaterial = new THREE.MeshDepthMaterial({
            depthPacking: THREE.RGBADepthPacking,
            map: this.coreTexture,
            alphaTest: 0.5
        });

        const dummy = new THREE.Object3D();
        const goldenAngle = Math.PI * (3 - Math.sqrt(5));

        for (let i = 0; i < count; i++) {
            const t = i / count;
            const y = Math.pow(t, 0.9) * (this.treeParams.height - 3) + 2;
            const maxR = this.treeParams.baseRadius * (1 - t) * 0.82;
            const r = Math.random() * maxR;

            const theta = i * goldenAngle;
            const x = Math.cos(theta) * r;
            const z = Math.sin(theta) * r;

            dummy.position.set(x, y, z);
            dummy.lookAt(x * 2, y, z * 2);
            dummy.rotateX(Math.PI/2 - 0.1 + (Math.random() - 0.5));
            dummy.rotateY(Math.random() * Math.PI);
            dummy.rotateZ((Math.random() - 0.5) * 0.5);

            const s = (3.5 + Math.random() * 2.5) * (1.0 - t);
            dummy.scale.set(s, s, s);

            dummy.updateMatrix();
            mesh.setMatrixAt(i, dummy.matrix);
        }

        this.group.add(mesh);
    }

    addLights() {
        const lightCount = 2000; // Reduced slightly
        const geometry = new THREE.BufferGeometry();
        const positions = [];
        const colors = [];
        const colorPalette = [
            new THREE.Color(1.0, 0.2, 0.2), 
            new THREE.Color(0.2, 1.0, 0.2), 
            new THREE.Color(0.3, 0.5, 1.0), 
            new THREE.Color(1.0, 0.8, 0.1), 
            new THREE.Color(0.8, 0.2, 1.0) 
        ];

        const height = this.treeGeometry.height;
        const spiralLoops = 9; 

        for (let i = 0; i < lightCount; i++) {
            const t = i / lightCount;
            const y = Math.pow(t, 0.9) * (height - 4) + 3; 
            const maxRadius = 17.4; // Approximated
            const profileRadius = maxRadius * (1 - t) * 0.9;
            const radius = profileRadius * (0.85 + Math.random() * 0.3);

            const bandCenter = t * Math.PI * 2 * spiralLoops;
            const spread = (Math.random() - 0.5) * 1.6;
            const theta = bandCenter + spread;

            const x = Math.cos(theta) * radius;
            const z = Math.sin(theta) * radius;

            positions.push(x, y, z);

            const color = colorPalette[Math.floor(Math.random() * colorPalette.length)];
            const intensity = (0.5 + Math.random() * 0.5) * 1.8;
            colors.push(color.r * intensity, color.g * intensity, color.b * intensity);
        }

        geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));

        this.lightMaterial = new THREE.PointsMaterial({
            size: 1.2,
            vertexColors: true,
            map: this.createLightTexture(),
            transparent: true,
            opacity: 0.9,
            blending: THREE.AdditiveBlending,
            depthWrite: false
        });

        this.lights = new THREE.Points(geometry, this.lightMaterial);
        this.group.add(this.lights);
    }

    createLightTexture() {
        const canvas = document.createElement('canvas');
        canvas.width = 32;
        canvas.height = 32;
        const ctx = canvas.getContext('2d');
        const grad = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
        grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
        grad.addColorStop(0.2, 'rgba(255, 255, 255, 0.8)');
        grad.addColorStop(0.5, 'rgba(255, 255, 255, 0.2)');
        grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, 32, 32);
        const texture = new THREE.CanvasTexture(canvas);
        return texture;
    }

    update(time) {
        this.windUniforms.time.value = time;
        const swayAmt = 0.00375;
        const swaySpeed = 0.8;
        this.group.rotation.z = Math.sin(time * swaySpeed) * swayAmt;
        this.group.rotation.x = Math.cos(time * swaySpeed * 0.7) * swayAmt;
    }

    setTrunkDarkness(value) {
        if (this.trunkMat) {
            this.trunkMat.color.copy(this.trunkBaseColor).lerp(new THREE.Color(0x000000), value);
        }
    }

    setCoreDarkness(value) {
        if (this.coreMat) {
            this.coreMat.color.copy(this.coreBaseColor).lerp(new THREE.Color(0x000000), value);
        }
    }
}