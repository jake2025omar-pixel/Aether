import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { CompanionRig } from './CompanionRig';
import { applyNeonWorld3SpatialLayout } from './neonWorld3Layout';
import { createDigitalClockDisplay } from './digitalClockDisplay';
import { ensureModernRoomFurniture } from './modernRoomFurniture';
import { attachNeonWorld3TimeOfDay } from './timeOfDay';
import { CompanionState, CompanionEmotion, COMPANION_DISPLAY_NAME } from '../../lib/companionPersonality';
import { dispose3DResource, loadWeb3DAsset } from '@/Aether/3D/Preview/AssetPreviewLoader';
import { FurnitureLayoutEngine } from '../../lib/environment/FurnitureLayoutEngine';
import { buildRoomNavigationGraph, RoomNavigationGraph, RoomNavigationPoint } from '../../lib/environment/RoomNavigationGraph';
import { Mic, Volume2, Sparkles, Brain } from 'lucide-react';
import { VisemeFrame } from '../../lib/phonemeLipSync';

export interface RoomEnvironment3DProps {
  companionState: CompanionState;
  companionEmotion: CompanionEmotion;
  visemeMouthOpen: number;
  visemeFrame?: VisemeFrame | null;
  companionModelUrl?: string | null;
  roomModelUrl?: string | null;
  onCompanionClick?: () => void;
  className?: string;
  currentSpeechText?: string | null;
}

/**
 * Creates a smooth radial aura texture for the ethereal ground disc
 * eliminating all harsh geometric boundaries.
 */
function createRadialGlowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const gradient = ctx.createRadialGradient(256, 256, 0, 256, 256, 256);
    gradient.addColorStop(0, 'rgba(168, 85, 247, 0.40)'); // Amethyst core
    gradient.addColorStop(0.28, 'rgba(147, 51, 234, 0.22)');
    gradient.addColorStop(0.60, 'rgba(56, 189, 248, 0.08)'); // Subtle cyan aura
    gradient.addColorStop(1, 'rgba(0, 0, 0, 0)'); // Full soft falloff
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 512, 512);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.generateMipmaps = true;
  return texture;
}



/**
 * Configures all VRM textures for ultra-crisp closeup rendering:
 * activates trilinear mipmapping, max hardware anisotropy, and linear filtering.
 */
function enhanceSceneTextures(root: THREE.Object3D, maxAnisotropy: number): void {
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      const mesh = obj as THREE.Mesh;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of materials) {
        if (!mat) continue;
        const record = mat as unknown as Record<string, unknown>;
        for (const key of Object.keys(record)) {
          const val = record[key];
          if (val && typeof val === 'object' && (val as THREE.Texture).isTexture) {
            const tex = val as THREE.Texture;
            tex.generateMipmaps = true;
            tex.minFilter = THREE.LinearMipmapLinearFilter;
            tex.magFilter = THREE.LinearFilter;
            tex.anisotropy = Math.max(tex.anisotropy || 1, maxAnisotropy);
            tex.needsUpdate = true;
          }
        }
      }
    }
  });
}

export const RoomEnvironment3D: React.FC<RoomEnvironment3DProps> = ({
  companionState,
  companionEmotion,
  visemeMouthOpen,
  visemeFrame,
  companionModelUrl,
  roomModelUrl,
  onCompanionClick,
  className = '',
  currentSpeechText = null,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const companionRigRef = useRef<CompanionRig | null>(null);
  const floorGlowRef = useRef<THREE.PointLight | null>(null);
  const animFrameIdRef = useRef<number | null>(null);

  const stateRef = useRef(companionState);
  const emotionRef = useRef(companionEmotion);
  const visemeRef = useRef(visemeMouthOpen);
  const visemeFrameRef = useRef<VisemeFrame | null | undefined>(visemeFrame);
  const motionEnabledRef = useRef(true);
  const targetLookPosRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 1.25, 2.7));
  const interactionClickRef = useRef<((clientX: number, clientY: number) => boolean) | null>(null);
  const navigationGraphRef = useRef<RoomNavigationGraph | null>(null);
  const restPoseRequestRef = useRef<{
    pose: 'SITTING' | 'LYING';
    position: THREE.Vector3;
    anchorPosition: THREE.Vector3;
    surfaceY: number;
    faceYaw: number;
  } | null>(null);
  const hasDraggedRef = useRef(false);

  stateRef.current = companionState;
  emotionRef.current = companionEmotion;
  visemeRef.current = visemeMouthOpen;
  visemeFrameRef.current = visemeFrame;

  // Sync Emotion & Visemes to 3D Companion Rig
  useEffect(() => {
    if (companionRigRef.current) {
      companionRigRef.current.setEmotion(companionEmotion);
    }
  }, [companionEmotion]);

  useEffect(() => {
    if (companionRigRef.current) {
      companionRigRef.current.setViseme(visemeMouthOpen, visemeFrame);
    }
  }, [visemeMouthOpen, visemeFrame]);

  useEffect(() => {
    if (companionRigRef.current) {
      companionRigRef.current.setState(companionState);
    }
  }, [companionState]);

  useEffect(() => {
    if (companionRigRef.current) {
      if (currentSpeechText) {
        companionRigRef.current.onSpeechStart(currentSpeechText);
      } else {
        companionRigRef.current.onSpeechEnd();
      }
    }
  }, [currentSpeechText]);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncMotionPreference = () => {
      motionEnabledRef.current = !preference.matches;
      companionRigRef.current?.setMotionEnabled(motionEnabledRef.current);
    };
    syncMotionPreference();
    preference.addEventListener('change', syncMotionPreference);
    return () => preference.removeEventListener('change', syncMotionPreference);
  }, []);

  // Performance Director External Triggers (Developer Mode & Interaction Bus)
  useEffect(() => {
    const handleAction = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.action && companionRigRef.current) {
        companionRigRef.current.triggerAction(detail.action, true);
      }
    };
    const handleFacial = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.style && companionRigRef.current) {
        companionRigRef.current.triggerFacialStyle(detail.style, detail.duration || 3.5);
      }
    };
    const handleNav = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (companionRigRef.current) {
        const graphPoint = typeof detail?.pointId === 'string'
          ? navigationGraphRef.current?.points.find((point) => point.id === detail.pointId)
          : null;
        if (graphPoint) {
          const finalPosePoint = graphPoint.kind === 'BED_APPROACH'
            ? navigationGraphRef.current?.interactionPoints.find((point) => point.kind === 'BED_LIE')
            : graphPoint.kind === 'SOFA_APPROACH'
              ? navigationGraphRef.current?.interactionPoints.find((point) => point.kind === 'SOFA_SIT')
              : null;
          const anchorPosition = finalPosePoint
            ? finalPosePoint.position.clone().setY(0)
            : graphPoint.position.clone().setY(0);
          // Keep the seated pelvis just inside the cushion; a large forward
          // offset makes the avatar look as if it is sitting in front of the sofa.
          if (finalPosePoint?.kind === 'SOFA_SIT') {
            const facing = new THREE.Vector3(
              Math.sin(finalPosePoint.faceDirection ?? 0),
              0,
              Math.cos(finalPosePoint.faceDirection ?? 0),
            );
            anchorPosition.addScaledVector(facing, 0.08);
          }
          restPoseRequestRef.current = finalPosePoint
            ? {
              pose: finalPosePoint.kind === 'BED_LIE' ? 'LYING' : 'SITTING',
              position: graphPoint.position.clone().setY(0),
              anchorPosition,
              surfaceY: finalPosePoint.position.y,
              faceYaw: finalPosePoint.faceDirection ?? graphPoint.faceDirection ?? 0,
            }
            : null;
          companionRigRef.current.navigateTo(graphPoint.position, graphPoint.faceDirection);
        } else if (detail?.position) {
          companionRigRef.current.navigateTo(detail.position, detail.faceYaw);
        }
      }
    };
    const handleToggleRoam = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (typeof detail?.enabled === 'boolean' && companionRigRef.current) {
        companionRigRef.current.setAutonomousNavigation(detail.enabled);
      }
    };

    window.addEventListener('aether:trigger-action', handleAction);
    window.addEventListener('aether:trigger-facial', handleFacial);
    window.addEventListener('aether:trigger-nav', handleNav);
    window.addEventListener('aether:toggle-roam', handleToggleRoam);

    return () => {
      window.removeEventListener('aether:trigger-action', handleAction);
      window.removeEventListener('aether:trigger-facial', handleFacial);
      window.removeEventListener('aether:trigger-nav', handleNav);
      window.removeEventListener('aether:toggle-roam', handleToggleRoam);
    };
  }, []);

  // Main 3D Room & Companion Scene Setup
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    // 1. Scene setup: boundless deep obsidian void seamlessly faded with fog
    const scene = new THREE.Scene();
    sceneRef.current = scene;
    const BG_COLOR = 0x06030b;
    scene.background = new THREE.Color(BG_COLOR);
    scene.fog = new THREE.FogExp2(BG_COLOR, 0.035);

    // 2. Camera setup - centered directly on companion at eye/chest level
    const portraitViewport = height > width * 1.08;
    const initialCameraDistance = portraitViewport ? 2.65 : 2.85;
    const initialFocusY = portraitViewport ? 1.42 : 1.35;

    const camera = new THREE.PerspectiveCamera(portraitViewport ? 78 : 74, width / height, 0.1, 100);
    camera.position.set(0, initialFocusY, initialCameraDistance);
    camera.lookAt(0, initialFocusY, 0);
    cameraRef.current = camera;
    targetLookPosRef.current.copy(camera.position);

    // 3. WebGL Renderer with High-DPI support, ACES tone mapping, and sRGB color
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
    });
    rendererRef.current = renderer;
    const deviceInfo = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };
    const lowPowerDevice = Boolean(deviceInfo.connection?.saveData)
      || (deviceInfo.deviceMemory !== undefined && deviceInfo.deviceMemory <= 4)
      || (navigator.hardwareConcurrency !== undefined && navigator.hardwareConcurrency <= 4);
    const highPowerDevice = !lowPowerDevice
      && (deviceInfo.deviceMemory === undefined || deviceInfo.deviceMemory >= 8)
      && (navigator.hardwareConcurrency === undefined || navigator.hardwareConcurrency >= 8);
    const pixelRatioCap = lowPowerDevice ? 1.5 : highPowerDevice ? 3 : 2.25;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, pixelRatioCap));
    renderer.setSize(width, height);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    // Anchor canvas firmly to the full window viewport so it cannot be squashed or compressed
    renderer.domElement.style.position = 'fixed';
    renderer.domElement.style.top = '0';
    renderer.domElement.style.left = '0';
    renderer.domElement.style.width = '100vw';
    renderer.domElement.style.height = '100svh';
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.pointerEvents = 'auto';
    renderer.domElement.style.touchAction = 'none';
    container.style.touchAction = 'none';

    container.appendChild(renderer.domElement);
    const maxAnisotropy = renderer.capabilities.getMaxAnisotropy();

    // 4. Lighting Rig (Soft Amethyst Studio & Warm Key)
    const ambientLight = new THREE.AmbientLight(0x1b2a3d, 0.72);
    scene.add(ambientLight);

    // Keep the room comfortably readable at night; only the exterior sky should become dark.
    const interiorBounceLight = new THREE.HemisphereLight(0xffe2c4, 0x3a4654, 0.72);
    interiorBounceLight.name = 'Aether_Interior_Bounce_Light';
    scene.add(interiorBounceLight);

    const keyLight = new THREE.DirectionalLight(0xffead8, 2.15);
    keyLight.position.set(1.8, 3.8, 3.2);
    keyLight.castShadow = true;
    const shadowResolution = lowPowerDevice ? 512 : highPowerDevice ? 2048 : 1024;
    keyLight.shadow.mapSize.set(shadowResolution, shadowResolution);
    keyLight.shadow.camera.near = 0.5;
    keyLight.shadow.camera.far = 12;
    keyLight.shadow.camera.left = -5;
    keyLight.shadow.camera.right = 5;
    keyLight.shadow.camera.top = 5;
    keyLight.shadow.camera.bottom = -2;
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0x8fc8e8, 0.58);
    fillLight.position.set(-3.2, 2.8, 2.4);
    scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0x6ea8c7, 0.9);
    rimLight.position.set(0, 3.2, -2.8);
    scene.add(rimLight);

    floorGlowRef.current = null;

    // 5. Boundless, Immersive Room Environment (No box walls, no harsh lines or borders)
    const roomGroup = new THREE.Group();
    let navigationFloor: THREE.Mesh | null = null;

    // Large seamless floor: perfectly matches the fog color (0x06030b), disappearing into the horizon
    const floorGeo = new THREE.PlaneGeometry(120, 120);
    const floorMat = new THREE.MeshStandardMaterial({
      color: BG_COLOR,
      roughness: 0.32,
      metalness: 0.85,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = 0;
    floor.receiveShadow = true;
    roomGroup.add(floor);

    // Clean, unobstructed visual space (particles removed per user specification)
    scene.add(roomGroup);

    // Logical floor used only for touch/mouse navigation. It is transparent but
    // remains raycastable, so clicks on walls, wardrobe, TV, or other meshes are
    // rejected before a locomotion target is created.
    navigationFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(120, 120),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, colorWrite: false, depthWrite: false, side: THREE.DoubleSide }),
    );
    navigationFloor.name = 'Aether_Logical_Navigation_Floor';
    navigationFloor.rotation.x = -Math.PI / 2;
    navigationFloor.position.y = 0.004;
    scene.add(navigationFloor);

    // 6. Architectural Furniture Extraction & Spatial Layout Engine
    let isCancelled = false;
    const roomLoadController = new AbortController();
    const companionLoadController = new AbortController();
    const furnitureColliders: THREE.Box3[] = [];
    let wallClockInterval: number | null = null;
    let timeOfDayUpdateFrame: ((deltaSeconds: number) => void) | null = null;
    let bedInteractionMeshes: THREE.Object3D[] = [];
    let bedApproachPoint: THREE.Vector3 | null = null;
    let bedCenterPoint: THREE.Vector3 | null = null;
    let bedCollisionBox: THREE.Box3 | null = null;
    let roomMovementBounds: THREE.Box3 | null = null;
    let movementObstacleBoxes: THREE.Box3[] = [];
    let bedMarker: THREE.Mesh | null = null;
    let sofaMarker: THREE.Mesh | null = null;
    let navigationSurfaceMeshes: THREE.Object3D[] = [];
    let pendingRestPose: {
      pose: 'SITTING' | 'LYING';
      position: THREE.Vector3;
      anchorPosition: THREE.Vector3;
      surfaceY: number;
      faceYaw: number;
    } | null = null;

    const interactionRaycaster = new THREE.Raycaster();
    const interactionPointer = new THREE.Vector2();
    const floorRaycaster = new THREE.Raycaster();
    const floorPointer = new THREE.Vector2();

    const getInteractionHit = (clientX: number, clientY: number): THREE.Intersection | null => {
      if (!navigationSurfaceMeshes.length) return null;
      const rect = renderer.domElement.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      interactionPointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
      interactionRaycaster.setFromCamera(interactionPointer, camera);
      return interactionRaycaster.intersectObjects(navigationSurfaceMeshes, true)[0] || null;
    };

    if (roomModelUrl) {
      loadWeb3DAsset(roomModelUrl, false, roomLoadController.signal).then((res) => {
        if (isCancelled) {
          if (res.scene) dispose3DResource(res.scene);
          return;
        }
        if (!res.success || !res.scene) {
          return;
        }

        // Fit the authored shell to a human-scale room while preserving every
        // source furniture hierarchy and its proportions.
        const originalBounds = new THREE.Box3().setFromObject(res.scene);
        const originalSize = originalBounds.getSize(new THREE.Vector3());
        const roomScale = originalSize.y > 0 ? Math.min(1, 3.8 / originalSize.y) : 1;
        res.scene.scale.setScalar(roomScale);
        res.scene.position.y += -originalBounds.min.y * roomScale;

        ensureModernRoomFurniture(res.scene);
        applyNeonWorld3SpatialLayout(res.scene);
        enhanceSceneTextures(res.scene, maxAnisotropy);
        res.scene.updateMatrixWorld(true);

        const timeOfDay = attachNeonWorld3TimeOfDay(res.scene, scene, {
          ambient: ambientLight,
          key: keyLight,
          fill: fillLight,
          rim: rimLight,
        });
        timeOfDayUpdateFrame = timeOfDay.update;

        // Render the original wall-clock face with a crisp, live seven-segment display.
        const alarmCase = res.scene.getObjectByName('Alarm');
        let clockDisplay: ReturnType<typeof createDigitalClockDisplay> | null = null;
        if (alarmCase) {
          const alarmBounds = new THREE.Box3().setFromObject(alarmCase);
          const alarmSize = alarmBounds.getSize(new THREE.Vector3());
          const alarmCenter = alarmBounds.getCenter(new THREE.Vector3());
          if (alarmSize.x > 0 && alarmSize.y > 0) {
            clockDisplay = createDigitalClockDisplay(alarmSize.x / roomScale, alarmSize.y / roomScale);
            clockDisplay.group.position.copy(res.scene.worldToLocal(new THREE.Vector3(
              alarmCenter.x, alarmCenter.y, alarmBounds.max.z + 0.003,
            )));
            clockDisplay.group.quaternion.copy(res.scene.getWorldQuaternion(new THREE.Quaternion()).invert());
            res.scene.add(clockDisplay.group);
            clockDisplay.update();
          }
        }
        const refreshLocalClockAndDaylight = () => {
          clockDisplay?.update();
          timeOfDay.refresh(new Date());
        };
        refreshLocalClockAndDaylight();
        wallClockInterval = window.setInterval(refreshLocalClockAndDaylight, 15_000);

        // FurnitureLayoutEngine measures the original assets in place and derives colliders
        const layoutResult = FurnitureLayoutEngine.extractAndOrganize(res.scene, {
          companionCenter: new THREE.Vector3(0, 0, 0),
          companionSafeRadius: 0.42,
          preserveSourceAssets: true,
        });

        res.scene.traverse((node) => {
          if ((node as THREE.Mesh).isMesh) {
            const mesh = node as THREE.Mesh;
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            for (const material of materials) {
              material.side = THREE.DoubleSide;
              if (material instanceof THREE.MeshStandardMaterial && material.name.toLowerCase().includes('led')) {
                material.emissive.set(0x22d3ee);
                material.emissiveIntensity = Math.min(Math.max(material.emissiveIntensity, 1.2), 1.8);
              }
              material.needsUpdate = true;
            }
          }
        });

        // Hide the fallback floor plane so the authored wood floor shows seamlessly
        floor.visible = false;
        scene.add(res.scene);
        res.scene.updateMatrixWorld(true);
        furnitureColliders.push(...layoutResult.colliders);

        // Dense navigation graph and semantic interaction surfaces.
        const bedRoot = res.scene.getObjectByName('BoxBed_BoxBed_Root');
        const sofaRoot = res.scene.getObjectByName('Aether_Modern_Sofa_Root');
        roomMovementBounds = res.scene.getObjectByName('Base1')
          ? new THREE.Box3().setFromObject(res.scene.getObjectByName('Base1')!)
          : new THREE.Box3().setFromObject(res.scene);
        movementObstacleBoxes = furnitureColliders.map((bounds) => bounds.clone());

        const navigationSurfaces: Array<{
          id: string;
          kind: 'BED_LIE' | 'SOFA_SIT';
          root: THREE.Object3D;
          bounds: THREE.Box3;
          surfaceY: number;
          facing: THREE.Vector3;
        }> = [];

        if (bedRoot) {
          bedCollisionBox = new THREE.Box3().setFromObject(bedRoot);
          if (!movementObstacleBoxes.some((bounds) => bounds.containsBox(bedCollisionBox!))) {
            movementObstacleBoxes.push(bedCollisionBox.clone());
          }
          bedCenterPoint = bedCollisionBox.getCenter(new THREE.Vector3());
          const bedSize = bedCollisionBox.getSize(new THREE.Vector3());
          const towardRoomCenter = new THREE.Vector3(-bedCenterPoint.x, 0, -bedCenterPoint.z);
          if (towardRoomCenter.lengthSq() < 0.01) towardRoomCenter.set(0, 0, 1);
          towardRoomCenter.normalize();
          // Use the visible sleep surface. Using the fitted sheet here placed
          // the avatar below the duvet, making the body appear to penetrate or
          // disappear into the bed from low camera angles.
          const bedSurfaceNode = bedRoot.getObjectByName('AetherBed_Duvet')
            || bedRoot.getObjectByName('AetherBed_FittedSheet')
            || bedRoot.getObjectByName('AetherBed_Mattress');
          const bedSurfaceBounds = bedSurfaceNode
            ? new THREE.Box3().setFromObject(bedSurfaceNode)
            : bedCollisionBox.clone();
          const bedSurfaceY = bedSurfaceNode ? bedSurfaceBounds.max.y : bedCollisionBox.min.y + 0.74;
          const projectedHalfExtent = Math.abs(towardRoomCenter.x) * bedSize.x * 0.5 + Math.abs(towardRoomCenter.z) * bedSize.z * 0.5;
          bedApproachPoint = bedCenterPoint.clone().addScaledVector(towardRoomCenter, projectedHalfExtent + 0.42);
          bedApproachPoint.y = 0;
          bedRoot.userData.interactionPoint = {
            id: 'bed-rest-approach', type: 'approach',
            target: bedApproachPoint.toArray(), face: bedCenterPoint.toArray(),
          };
          const hitTargetHeight = 0.08;
          const bedHitTarget = new THREE.Mesh(
            new THREE.BoxGeometry(bedSize.x * 0.92, hitTargetHeight, bedSize.z * 0.88),
            new THREE.MeshBasicMaterial({ color: 0x67e8f9, transparent: true, opacity: 0, colorWrite: false, depthWrite: false, side: THREE.DoubleSide }),
          );
          bedHitTarget.name = 'InteractionTarget_BedSurface';
          bedHitTarget.position.set(bedCenterPoint.x, bedSurfaceY, bedCenterPoint.z);
          bedHitTarget.userData.navigationInteraction = { surfaceId: 'bed-primary', pose: 'LYING', surfaceY: bedSurfaceY, faceYaw: Math.atan2(towardRoomCenter.x, towardRoomCenter.z) };
          scene.add(bedHitTarget);
          bedInteractionMeshes = [bedHitTarget];
          navigationSurfaceMeshes.push(bedHitTarget);
          navigationSurfaces.push({ id: 'bed-primary', kind: 'BED_LIE', root: bedRoot, bounds: bedSurfaceBounds, surfaceY: bedSurfaceY, facing: towardRoomCenter });

          bedMarker = new THREE.Mesh(
            new THREE.RingGeometry(0.12, 0.16, 28),
            new THREE.MeshBasicMaterial({ color: 0x67e8f9, transparent: true, opacity: 0.42, depthWrite: false, side: THREE.DoubleSide }),
          );
          bedMarker.name = 'InteractionPoint_BedApproach';
          bedMarker.rotation.x = -Math.PI / 2;
          bedMarker.position.copy(bedApproachPoint);
          bedMarker.position.y += 0.008;
          bedMarker.visible = false;
          bedMarker.userData.interactionPoint = bedRoot.userData.interactionPoint;
          scene.add(bedMarker);
        }

        if (sofaRoot) {
          const seatNode = sofaRoot.getObjectByName('Sofa_Seat');
          const sofaBounds = new THREE.Box3().setFromObject(seatNode || sofaRoot);
          const sofaSurfaceY = seatNode ? sofaBounds.max.y : sofaBounds.min.y + 0.55;
          const sofaFacing = new THREE.Vector3(0, 0, 1).applyQuaternion(sofaRoot.getWorldQuaternion(new THREE.Quaternion())).setY(0).normalize();
          const sofaHitTarget = new THREE.Mesh(
            new THREE.BoxGeometry(Math.max(0.6, sofaBounds.getSize(new THREE.Vector3()).x * 0.84), 0.08, Math.max(0.45, sofaBounds.getSize(new THREE.Vector3()).z * 0.82)),
            new THREE.MeshBasicMaterial({ color: 0xa855f7, transparent: true, opacity: 0, colorWrite: false, depthWrite: false, side: THREE.DoubleSide }),
          );
          sofaHitTarget.name = 'InteractionTarget_SofaSeat';
          sofaHitTarget.position.set(sofaBounds.getCenter(new THREE.Vector3()).x, sofaSurfaceY, sofaBounds.getCenter(new THREE.Vector3()).z);
          sofaHitTarget.userData.navigationInteraction = { surfaceId: 'sofa-main', pose: 'SITTING', surfaceY: sofaSurfaceY, faceYaw: Math.atan2(sofaFacing.x, sofaFacing.z) };
          scene.add(sofaHitTarget);
          navigationSurfaceMeshes.push(sofaHitTarget);
          navigationSurfaces.push({ id: 'sofa-main', kind: 'SOFA_SIT', root: sofaRoot, bounds: sofaBounds, surfaceY: sofaSurfaceY, facing: sofaFacing });
          sofaMarker = new THREE.Mesh(
            new THREE.RingGeometry(0.12, 0.16, 28),
            new THREE.MeshBasicMaterial({ color: 0xa855f7, transparent: true, opacity: 0.42, depthWrite: false, side: THREE.DoubleSide }),
          );
          sofaMarker.name = 'InteractionPoint_SofaSeat';
          sofaMarker.rotation.x = -Math.PI / 2;
          sofaMarker.position.set(sofaBounds.getCenter(new THREE.Vector3()).x, 0.008, sofaBounds.getCenter(new THREE.Vector3()).z);
          sofaMarker.visible = false;
          scene.add(sofaMarker);
        }

        navigationGraphRef.current = buildRoomNavigationGraph(
          roomMovementBounds,
          movementObstacleBoxes.map((box) => box.clone().expandByVector(new THREE.Vector3(0.02, 0, 0.02))),
          navigationSurfaces.map((surface) => ({ id: surface.id, kind: surface.kind, bounds: surface.bounds, surfaceY: surface.surfaceY, facing: surface.facing })),
          { spacing: 0.18, radius: 0.28, minimumFloorPoints: 1000 },
        );

        interactionClickRef.current = (clientX, clientY) => {
          const rig = companionRigRef.current;
          if (!rig || !roomMovementBounds || !navigationFloor) return false;
          const interactionHit = getInteractionHit(clientX, clientY);
          if (interactionHit) {
            const interaction = interactionHit.object.userData.navigationInteraction as { pose: 'SITTING' | 'LYING'; surfaceY: number; faceYaw: number } | undefined;
            const interactionPoint = navigationGraphRef.current?.interactionPoints.find((point) => point.kind === (interaction?.pose === 'LYING' ? 'BED_APPROACH' : 'SOFA_APPROACH'));
            if (!interaction || !interactionPoint) return true;
            const from = rig.root.position.clone().setY(0);
            const to = interactionPoint.position.clone().setY(0);
            const obstacles = movementObstacleBoxes.map((bounds) => bounds.clone().expandByVector(new THREE.Vector3(0.28, 0.18, 0.28)));
            const pathBlocked = Array.from({ length: 32 }, (_, step) => from.clone().lerp(to, (step + 1) / 32)).some((point) => obstacles.some((obstacle) => obstacle.containsPoint(point)));
            if (pathBlocked) return true;
            const finalPosePoint = navigationGraphRef.current?.interactionPoints.find((point) =>
              point.kind === (interaction.pose === 'LYING' ? 'BED_LIE' : 'SOFA_SIT'));
            const anchorPosition = finalPosePoint?.position.clone().setY(0) || to.clone();
            if (interaction.pose === 'SITTING') {
              anchorPosition.add(new THREE.Vector3(Math.sin(interaction.faceYaw), 0, Math.cos(interaction.faceYaw)).multiplyScalar(0.08));
            }
            pendingRestPose = {
              pose: interaction.pose,
              position: to,
              anchorPosition,
              surfaceY: interaction.surfaceY,
              faceYaw: interaction.faceYaw,
            };
            rig.navigateTo(to, interaction.faceYaw);
            if (interaction.pose === 'LYING' && bedMarker) bedMarker.visible = true;
            if (interaction.pose === 'SITTING' && sofaMarker) sofaMarker.visible = true;
            return true;
          }

          const rect = renderer.domElement.getBoundingClientRect();
          floorPointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
          floorRaycaster.setFromCamera(floorPointer, camera);
          const floorHit = floorRaycaster.intersectObject(navigationFloor, false)[0];
          if (!floorHit) return true;
          const roomHit = floorRaycaster.intersectObject(res.scene!, true)[0];
          const hitName = roomHit?.object.name.toLowerCase() || '';
          const isFloorSurface = hitName.includes('floor') || hitName.includes('carpet') || hitName.includes('rug') || hitName.includes('ground');
          if (roomHit && roomHit.distance < floorHit.distance - 0.02 && !isFloorSurface) return true;

          const clicked = floorHit.point.clone().setY(0);
          const nearest = navigationGraphRef.current?.walkableFloorPoints.reduce<RoomNavigationPoint | null>((best, point) => {
            if (!best) return point;
            return point.position.distanceToSquared(clicked) < best.position.distanceToSquared(clicked) ? point : best;
          }, null);
          if (!nearest) return true;
          pendingRestPose = null;
          if (bedMarker) bedMarker.visible = false;
          if (sofaMarker) sofaMarker.visible = false;
          rig.navigateTo(nearest.position);
          return true;
        };

        // Feed collision barriers to companion rig if already mounted
        if (companionRigRef.current) {
          companionRigRef.current.setFurnitureColliders(furnitureColliders);
          companionRigRef.current.setRoomBounds(roomMovementBounds);
        }

        // Adjust studio ambiance for authentic high-end penthouse interior
        ambientLight.color.setHex(0x766e63);
        ambientLight.intensity = 0.9;
        keyLight.intensity = 1.35;
        fillLight.intensity = 0.42;
        rimLight.intensity = 0.52;
        renderer.toneMappingExposure = 1.02;

        const cyanBounce = new THREE.PointLight(0x22d3ee, 0.48, 5.5, 2);
        cyanBounce.position.set(-2.6, 1.8, -1.4);
        const violetBounce = new THREE.PointLight(0xa855f7, 0.24, 5.5, 2);
        violetBounce.position.set(2.4, 1.7, -1.2);
        scene.add(cyanBounce, violetBounce);
      }).catch(() => {
        // Procedural room fallback
      });
    }

    // 7. Mount Companion Rig & Enhance VRM Textures
    const mountFallbackRig = () => {
      if (isCancelled || companionRigRef.current) return;
      const rig = new CompanionRig(null);
      companionRigRef.current = rig;
      rig.root.position.set(0, 0, 0);
      if (furnitureColliders.length > 0) {
        rig.setFurnitureColliders(furnitureColliders);
      }
      rig.setRoomBounds(roomMovementBounds);
      scene.add(rig.root);
      rig.setEmotion(emotionRef.current);
      rig.setViseme(visemeRef.current, visemeFrameRef.current);
      rig.setState(stateRef.current);
      rig.setMotionEnabled(motionEnabledRef.current);
    };

    if (companionModelUrl) {
      loadWeb3DAsset(companionModelUrl, true, companionLoadController.signal).then((res) => {
        if (isCancelled) {
          if (res.vrm?.scene || res.scene) dispose3DResource(res.vrm?.scene || res.scene);
          return;
        }
        if (!res.success || !res.vrm) {
          console.warn('[Aether] Ramona VRM could not be loaded; using the fallback rig.', res.error || 'VRM data was not present in the loaded asset.');
          mountFallbackRig();
          return;
        }

        // Apply anisotropic filtering and trilinear mipmapping across all textures
        enhanceSceneTextures(res.vrm.scene, maxAnisotropy);

        const rig = new CompanionRig(res.vrm);
        companionRigRef.current = rig;
        rig.root.position.set(0, 0, 0);
        if (furnitureColliders.length > 0) {
          rig.setFurnitureColliders(furnitureColliders);
        }
        rig.setRoomBounds(roomMovementBounds);
        scene.add(rig.root);
        rig.setEmotion(emotionRef.current);
        rig.setViseme(visemeRef.current, visemeFrameRef.current);
        rig.setState(stateRef.current);
        rig.setMotionEnabled(motionEnabledRef.current);
      }).catch((error: unknown) => {
        console.warn('[Aether] Ramona VRM loading failed; using the fallback rig.', error instanceof Error ? error.message : 'Unknown loading error.');
        mountFallbackRig();
      });
    } else {
      mountFallbackRig();
    }

    // 8. Interactive 360° companion camera with ultra-smooth cinematic physics
    const MIN_DISTANCE = portraitViewport ? 1.65 : 1.55;
    const MAX_DISTANCE = highPowerDevice ? 4.1 : 3.65;
    let currentCamDist = initialCameraDistance;
    let targetCamDist = initialCameraDistance;
    let currentYaw = 0.0;
    let targetYaw = 0.0;
    let currentPitch = 0.0;
    let targetPitch = 0.0;
    let yawVelocity = 0;
    let pitchVelocity = 0;
    let lastMoveTime = performance.now();
    let isOrbiting = false;
    let lastPointerX = 0;
    let lastPointerY = 0;
    let lastTouchX = 0;
    let lastTouchY = 0;

    const currentRoomFocus = new THREE.Vector3(0.0, initialFocusY, 0.0);
    const targetRoomFocus = new THREE.Vector3(0.0, initialFocusY, 0.0);
    const ROTATION_SENSITIVITY_MOUSE = 0.0032;
    const ROTATION_SENSITIVITY_TOUCH = 0.0038;

    // Touch gesture tracking (1 finger = orbit, 2 fingers = smooth pinch-to-zoom)
    let isPinching = false;
    let initialPinchDist = 0;
    let pinchStartCamDist = initialCameraDistance;

    const handleTouchStart = (e: TouchEvent) => {
      hasDraggedRef.current = false;
      if (e.touches.length === 2) {
        isPinching = true;
        initialPinchDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        pinchStartCamDist = targetCamDist;
        yawVelocity = 0;
        pitchVelocity = 0;
      } else if (e.touches.length === 1) {
        isOrbiting = true;
        lastTouchX = e.touches[0].clientX;
        lastTouchY = e.touches[0].clientY;
        lastMoveTime = performance.now();
        yawVelocity = 0;
        pitchVelocity = 0;
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && isPinching && initialPinchDist > 0) {
        e.preventDefault();
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const scaleFactor = initialPinchDist / Math.max(dist, 10);
        targetCamDist = THREE.MathUtils.clamp(pinchStartCamDist * scaleFactor, MIN_DISTANCE, MAX_DISTANCE);
      } else if (e.touches.length === 1 && !isPinching) {
        e.preventDefault();
        const now = performance.now();
        const dt = Math.max((now - lastMoveTime) / 1000, 0.008);
        lastMoveTime = now;
        const t = e.touches[0];
        const dx = (t.clientX - lastTouchX) * ROTATION_SENSITIVITY_TOUCH;
        const dy = (t.clientY - lastTouchY) * ROTATION_SENSITIVITY_TOUCH;
        if (Math.abs(dx) + Math.abs(dy) > 0.012) hasDraggedRef.current = true;
        targetYaw -= dx;
        targetPitch = THREE.MathUtils.clamp(targetPitch + dy, -0.12, 0.45);

        // Filtered velocity for fluid release inertia
        const instYawVel = -dx / dt;
        const instPitchVel = dy / dt;
        yawVelocity = yawVelocity * 0.35 + instYawVel * 0.65;
        pitchVelocity = pitchVelocity * 0.35 + instPitchVel * 0.65;
        lastTouchX = t.clientX;
        lastTouchY = t.clientY;
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        isPinching = false;
      }
      if (e.touches.length === 0) {
        isOrbiting = false;
        yawVelocity = THREE.MathUtils.clamp(yawVelocity, -3.5, 3.5);
        pitchVelocity = THREE.MathUtils.clamp(pitchVelocity, -2.2, 2.2);
      }
    };

    // Desktop Mouse Wheel Zoom
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const zoomStep = Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY) * 0.002, 0.32);
      targetCamDist = THREE.MathUtils.clamp(targetCamDist + zoomStep, MIN_DISTANCE, MAX_DISTANCE);
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      hasDraggedRef.current = false;
      isOrbiting = true;
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
      lastMoveTime = performance.now();
      yawVelocity = 0;
      pitchVelocity = 0;
      container.setPointerCapture?.(e.pointerId);
    };

    const handlePointerMove = (e: PointerEvent) => {
      if (!isOrbiting || e.pointerType === 'touch') return;
      const now = performance.now();
      const dt = Math.max((now - lastMoveTime) / 1000, 0.008);
      lastMoveTime = now;
      const dx = (e.clientX - lastPointerX) * ROTATION_SENSITIVITY_MOUSE;
      const dy = (e.clientY - lastPointerY) * ROTATION_SENSITIVITY_MOUSE;
      if (Math.abs(dx) + Math.abs(dy) > 0.012) hasDraggedRef.current = true;
      targetYaw -= dx;
      targetPitch = THREE.MathUtils.clamp(targetPitch + dy, -0.12, 0.45);

      const instYawVel = -dx / dt;
      const instPitchVel = dy / dt;
      yawVelocity = yawVelocity * 0.35 + instYawVel * 0.65;
      pitchVelocity = pitchVelocity * 0.35 + instPitchVel * 0.65;
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
    };

    const handlePointerUp = () => {
      isOrbiting = false;
      yawVelocity = THREE.MathUtils.clamp(yawVelocity, -3.5, 3.5);
      pitchVelocity = THREE.MathUtils.clamp(pitchVelocity, -2.2, 2.2);
    };

    container.addEventListener('wheel', handleWheel, { passive: false });
    container.addEventListener('touchstart', handleTouchStart, { passive: true });
    container.addEventListener('touchmove', handleTouchMove, { passive: false });
    container.addEventListener('touchend', handleTouchEnd, { passive: true });
    container.addEventListener('pointerdown', handlePointerDown);
    container.addEventListener('pointermove', handlePointerMove);
    container.addEventListener('pointerup', handlePointerUp);
    container.addEventListener('pointercancel', handlePointerUp);

    // 9. Animation Loop
    const clock = new THREE.Clock();
    let wasMotionEnabled = true;

    const animate = () => {
      animFrameIdRef.current = requestAnimationFrame(animate);
      const delta = Math.min(clock.getDelta(), 0.1);
      const elapsed = clock.getElapsedTime();
      const motionEnabled = motionEnabledRef.current;

      // Ultra-smooth inertia gliding on release
      if (!isOrbiting) {
        if (Math.abs(yawVelocity) > 0.0001) {
          targetYaw += yawVelocity * delta;
          yawVelocity *= Math.pow(0.91, delta * 60);
        } else {
          yawVelocity = 0;
        }
        if (Math.abs(pitchVelocity) > 0.0001) {
          targetPitch = THREE.MathUtils.clamp(targetPitch + pitchVelocity * delta, -0.12, 0.45);
          pitchVelocity *= Math.pow(0.91, delta * 60);
        } else {
          pitchVelocity = 0;
        }
      }

      // Organic idle breathing sway when camera is resting
      const idleSway = motionEnabled && !isOrbiting && Math.abs(yawVelocity) < 0.02
        ? Math.sin(elapsed * 0.4) * 0.006
        : 0;

      // Silky frame-rate independent exponential dampening for focus target, yaw, pitch and distance
      currentRoomFocus.x = THREE.MathUtils.damp(currentRoomFocus.x, targetRoomFocus.x, 7.0, delta);
      currentRoomFocus.y = THREE.MathUtils.damp(currentRoomFocus.y, targetRoomFocus.y, 7.0, delta);
      currentRoomFocus.z = THREE.MathUtils.damp(currentRoomFocus.z, targetRoomFocus.z, 7.0, delta);

      currentYaw = THREE.MathUtils.damp(currentYaw, targetYaw + idleSway, 9.0, delta);
      currentPitch = THREE.MathUtils.damp(currentPitch, targetPitch, 9.0, delta);
      currentCamDist = THREE.MathUtils.damp(currentCamDist, targetCamDist, 7.5, delta);

      // True spherical projection without trigonometric distortion
      const cosPitch = Math.cos(currentPitch);
      const sinPitch = Math.sin(currentPitch);
      camera.position.x = currentRoomFocus.x + Math.sin(currentYaw) * cosPitch * currentCamDist;
      camera.position.y = currentRoomFocus.y + sinPitch * currentCamDist;
      camera.position.z = currentRoomFocus.z + Math.cos(currentYaw) * cosPitch * currentCamDist;
      if (roomMovementBounds && !roomMovementBounds.isEmpty()) {
        const inset = 0.34;
        camera.position.x = THREE.MathUtils.clamp(camera.position.x, roomMovementBounds.min.x + inset, roomMovementBounds.max.x - inset);
        camera.position.z = THREE.MathUtils.clamp(camera.position.z, roomMovementBounds.min.z + inset, roomMovementBounds.max.z - inset);
        camera.position.y = THREE.MathUtils.clamp(camera.position.y, roomMovementBounds.min.y + 0.72, roomMovementBounds.max.y - 0.38);
      }
      camera.lookAt(currentRoomFocus);
      targetLookPosRef.current.copy(camera.position);

      // Update Companion Rig (Idle Breathing, Blinking, Visemes, Look-At, Locomotion)
      if (companionRigRef.current) {
        companionRigRef.current.update(delta, elapsed, targetLookPosRef.current);
        if (pendingRestPose) {
          const distance = companionRigRef.current.root.position.distanceTo(new THREE.Vector3(
            pendingRestPose.position.x,
            companionRigRef.current.root.position.y,
            pendingRestPose.position.z,
          ));
          if (distance < 0.16) {
            companionRigRef.current.setRestPose(
              pendingRestPose.pose,
              pendingRestPose.surfaceY,
              pendingRestPose.faceYaw,
              pendingRestPose.anchorPosition,
            );
            pendingRestPose = null;
          }
        }
        if (!pendingRestPose && restPoseRequestRef.current) {
          const request = restPoseRequestRef.current;
          const distance = companionRigRef.current.root.position.distanceTo(new THREE.Vector3(
            request.position.x,
            companionRigRef.current.root.position.y,
            request.position.z,
          ));
          if (distance < 0.22) {
            companionRigRef.current.setRestPose(
              request.pose,
              request.surfaceY,
              request.faceYaw,
              request.anchorPosition,
            );
            restPoseRequestRef.current = null;
          }
        }
        targetRoomFocus.x = companionRigRef.current.root.position.x;
        targetRoomFocus.z = companionRigRef.current.root.position.z;
        // As the user zooms in, ease the focus from the chest toward the face.
        // The camera distance bounds and room clamps remain unchanged.
        const faceZoom = 1 - THREE.MathUtils.smoothstep(currentCamDist, MIN_DISTANCE + 0.12, 2.55);
        targetRoomFocus.y = THREE.MathUtils.lerp(initialFocusY, 1.58, faceZoom);
      }

      timeOfDayUpdateFrame?.(delta);
      wasMotionEnabled = motionEnabled;

      renderer.render(scene, camera);
    };

    animate();

    // 10. Robust Resize Handling
    let prevWidth = width;
    let prevHeight = height;

    const handleResize = (w: number, h: number) => {
      if (w <= 0 || h <= 0 || !cameraRef.current || !rendererRef.current) return;

      const isInputActive =
        document.activeElement?.tagName === 'INPUT' ||
        document.activeElement?.tagName === 'TEXTAREA';
      const isWidthConstant = Math.abs(w - prevWidth) < 20;
      const isHeightDrop = h < prevHeight - 70;
      const isHeightRestore = Math.abs(h - prevHeight) > 70 && !isHeightDrop;
      const isVisualViewportReduced =
        typeof window !== 'undefined' &&
        Boolean(window.visualViewport && window.visualViewport.height < prevHeight * 0.88);

      const isKeyboardEvent =
        isWidthConstant &&
        (isInputActive || isHeightDrop || isVisualViewportReduced || isHeightRestore);

      if (isKeyboardEvent) {
        return;
      }

      prevWidth = w;
      prevHeight = h;
      cameraRef.current.aspect = w / h;
      cameraRef.current.updateProjectionMatrix();
      rendererRef.current.setSize(w, h);
    };

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width: w, height: h } = entry.contentRect;
        handleResize(w, h);
      }
    });
    resizeObserver.observe(container);

    const onWindowResize = () => {
      handleResize(window.innerWidth, window.innerHeight);
    };
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('orientationchange', onWindowResize);

    return () => {
      isCancelled = true;
      interactionClickRef.current = null;
      navigationGraphRef.current = null;
      restPoseRequestRef.current = null;
      bedInteractionMeshes = [];
      bedApproachPoint = null;
      bedCenterPoint = null;
      bedCollisionBox = null;
      roomMovementBounds = null;
      movementObstacleBoxes = [];
      bedMarker = null;
      sofaMarker = null;
      navigationFloor = null;
      navigationSurfaceMeshes = [];
      pendingRestPose = null;

      if (wallClockInterval !== null) window.clearInterval(wallClockInterval);
      timeOfDayUpdateFrame = null;
      roomLoadController.abort();
      companionLoadController.abort();

      container.removeEventListener('wheel', handleWheel);
      container.removeEventListener('touchstart', handleTouchStart);
      container.removeEventListener('touchmove', handleTouchMove);
      container.removeEventListener('touchend', handleTouchEnd);
      container.removeEventListener('pointerdown', handlePointerDown);
      container.removeEventListener('pointermove', handlePointerMove);
      container.removeEventListener('pointerup', handlePointerUp);
      container.removeEventListener('pointercancel', handlePointerUp);
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('orientationchange', onWindowResize);

      if (animFrameIdRef.current) cancelAnimationFrame(animFrameIdRef.current);
      resizeObserver.disconnect();

      if (companionRigRef.current) {
        companionRigRef.current.dispose();
        companionRigRef.current = null;
      }

      dispose3DResource(scene);
      if (renderer.domElement && container.contains(renderer.domElement)) {
        container.removeChild(renderer.domElement);
      }
      scene.clear();
      renderer.dispose();
      rendererRef.current = null;
      sceneRef.current = null;
      cameraRef.current = null;
      floorGlowRef.current = null;
      animFrameIdRef.current = null;
    };
  }, [companionModelUrl, roomModelUrl]);

  // Render Status Badge Icon
  const getStatusIcon = () => {
    switch (companionState) {
      case 'LISTENING':
        return <Mic className="w-3.5 h-3.5 text-cyan-400 animate-pulse" />;
      case 'THINKING':
        return <Brain className="w-3.5 h-3.5 text-purple-300 animate-spin" />;
      case 'SPEAKING':
        return <Volume2 className="w-3.5 h-3.5 text-emerald-400 animate-bounce" />;
      default:
        return <Sparkles className="w-3.5 h-3.5 text-purple-400" />;
    }
  };

  const getStatusColor = () => {
    switch (companionState) {
      case 'LISTENING':
        return 'text-cyan-300 border-cyan-500/40 bg-cyan-950/40 shadow-[0_0_20px_rgba(6,182,212,0.35)]';
      case 'THINKING':
        return 'text-purple-300 border-purple-500/40 bg-purple-950/40 shadow-[0_0_20px_rgba(168,85,247,0.35)]';
      case 'SPEAKING':
        return 'text-emerald-300 border-emerald-500/40 bg-emerald-950/40 shadow-[0_0_20px_rgba(168,85,247,0.35)]';
      default:
        return 'text-white/80 border-purple-500/30 bg-black/40 shadow-[0_0_20px_-3px_rgba(168,85,247,0.25)]';
    }
  };

  return (
    <div
      style={{ touchAction: 'none' }}
      className={`aether-room-stage fixed inset-0 w-full h-full overflow-hidden select-none pointer-events-auto ${className}`}
    >
      {/* 3D WebGL Canvas */}
      <div
        ref={containerRef}
        onClick={(event) => {
          if (hasDraggedRef.current) {
            hasDraggedRef.current = false;
            return;
          }
          if (interactionClickRef.current?.(event.clientX, event.clientY)) return;
          onCompanionClick?.();
        }}
        className="fixed inset-0 w-full h-full cursor-grab active:cursor-grabbing"
      />

      {/* Subtle Companion Status Pill */}
      <div className="absolute top-20 left-1/2 -translate-x-1/2 z-20 pointer-events-none">
        <div
          className={`glass-nav-pill px-4 py-1.5 rounded-full flex items-center gap-2 border backdrop-blur-md transition-all duration-300 ${getStatusColor()}`}
        >
          {getStatusIcon()}
          <span className="text-xs font-medium tracking-wide">
            {COMPANION_DISPLAY_NAME}
          </span>
          <span className="text-[10px] opacity-60 font-mono tracking-wider uppercase">
            {companionState}
          </span>
          {companionEmotion !== 'NEUTRAL' && (
            <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-white/10 text-purple-200">
              {companionEmotion}
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
