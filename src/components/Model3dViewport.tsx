// SPDX-License-Identifier: MIT
// Copyright (c) 2026 wangzhuo

// 对话里的 GLB 3D 预览：本地 asset 协议读文件，three.js 渲染。
// 拖动按屏幕方向自由旋转模型（任意轴向、可翻到背面/底面，位姿无万向锁），
// 滚轮缩放；离开视口释放 WebGL 上下文，静止时不渲染。

import { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import type { Mesh, Object3D, Scene, WebGLRenderer } from "three";

import { cx, Icon } from "midou-ui";

type Phase = "loading" | "ready" | "error";

export function Model3dViewport({
  path,
  className,
}: {
  path: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const hostRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const resetRef = useRef<(() => void) | null>(null);
  const [visible, setVisible] = useState(false);
  const [phase, setPhase] = useState<Phase>("loading");
  const [error, setError] = useState<string | null>(null);

  // 消息列表可能很长：只有进入视口附近才创建 WebGL 上下文/解析 GLB。
  useEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => setVisible(Boolean(entries[0]?.isIntersecting)),
      { rootMargin: "360px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) {
      setPhase("loading");
      setError(null);
      return;
    }
    const mount = mountRef.current;
    if (!mount) return;

    let disposed = false;
    let frame = 0;
    let resizeObserver: ResizeObserver | null = null;
    let renderer: WebGLRenderer | null = null;
    let scene: Scene | null = null;
    let cleanupInput: (() => void) | null = null;

    setPhase("loading");
    setError(null);

    const disposeObject = (root: Object3D) => {
      root.traverse((object) => {
        // three 的 Object3D 遍历里只有 Mesh 持有 geometry/material。
        const mesh = object as Mesh;
        mesh.geometry?.dispose();
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const material of materials) {
          if (!material) continue;
          for (const value of Object.values(material)) {
            if (
              value &&
              typeof value === "object" &&
              "isTexture" in value &&
              value.isTexture &&
              "dispose" in value &&
              typeof value.dispose === "function"
            ) {
              value.dispose();
            }
          }
          material.dispose();
        }
      });
    };

    const cleanup = () => {
      disposed = true;
      cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      cleanupInput?.();
      cleanupInput = null;
      resetRef.current = null;
      if (scene) {
        disposeObject(scene);
        scene = null;
      }
      if (renderer) {
        renderer.dispose();
        renderer.forceContextLoss();
        renderer.domElement.remove();
        renderer = null;
      }
      mount.replaceChildren();
    };

    void (async () => {
      try {
        const [THREE, { GLTFLoader }] = await Promise.all([
          import("three"),
          import("three/examples/jsm/loaders/GLTFLoader.js"),
        ]);
        if (disposed) return;

        const width = Math.max(mount.clientWidth, 1);
        const height = Math.max(mount.clientHeight, 1);
        renderer = new THREE.WebGLRenderer({
          antialias: true,
          alpha: true,
          powerPreference: "high-performance",
        });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.setSize(width, height, false);
        renderer.setClearColor(0x000000, 0);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.1;
        const canvas = renderer.domElement;
        canvas.style.display = "block";
        canvas.style.width = "100%";
        canvas.style.height = "100%";
        canvas.style.touchAction = "none";
        canvas.style.cursor = "grab";
        canvas.setAttribute("aria-label", t("chat.model3dRotateHint"));
        mount.replaceChildren(canvas);

        scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(38, width / height, 0.01, 1000);
        camera.position.set(0, 0, 4);
        camera.lookAt(0, 0, 0);

        scene.add(new THREE.HemisphereLight(0xffffff, 0x6b7280, 2.2));
        const key = new THREE.DirectionalLight(0xffffff, 2.6);
        key.position.set(3, 5, 4);
        scene.add(key);
        const fill = new THREE.DirectionalLight(0xbcd2ff, 1.1);
        fill.position.set(-4, -2, -3);
        scene.add(fill);
        const rim = new THREE.DirectionalLight(0xffffff, 1.2);
        rim.position.set(0, -4, 5);
        scene.add(rim);

        // 按需渲染：只有加载/缩放/拖动/Resize 时画一帧，静止时不占 GPU。
        const draw = () => {
          frame = 0;
          if (disposed || !renderer || !scene) return;
          renderer.render(scene, camera);
        };
        const requestRender = () => {
          if (disposed || frame) return;
          frame = requestAnimationFrame(draw);
        };

        const resize = () => {
          if (!renderer || disposed || !mount.isConnected) return;
          const nextWidth = Math.max(mount.clientWidth, 1);
          const nextHeight = Math.max(mount.clientHeight, 1);
          renderer.setSize(nextWidth, nextHeight, false);
          camera.aspect = nextWidth / nextHeight;
          camera.updateProjectionMatrix();
          requestRender();
        };
        resizeObserver = new ResizeObserver(resize);
        resizeObserver.observe(mount);

        const loader = new GLTFLoader();
        loader.load(
          convertFileSrc(path),
          (gltf) => {
            if (disposed || !scene || !renderer) {
              disposeObject(gltf.scene);
              return;
            }
            const root = gltf.scene;
            // NUOMI / FLiTo 的 GLB 是 LiTo 坐标系：Z 朝上、+X 朝前（输入图片
            // 的正面）。上游 viewer 同样先把 Z-up 转到 three/glTF 的 Y-up，
            // 再用 +X 方向的相机看正面；不转的话会从头顶俯视，和输入图不一致。
            const litoToThree = new THREE.Quaternion().setFromAxisAngle(
              new THREE.Vector3(1, 0, 0),
              -Math.PI / 2,
            );
            root.quaternion.premultiply(litoToThree);
            root.updateMatrixWorld(true);
            const box = new THREE.Box3().setFromObject(root);
            if (box.isEmpty()) {
              disposeObject(root);
              setError("empty model");
              setPhase("error");
              return;
            }
            const size = box.getSize(new THREE.Vector3());
            const center = box.getCenter(new THREE.Vector3());
            const radius = Math.max(size.x, size.y, size.z) * 0.5 || 1;
            // 居中到原点，之后所有旋转绕模型中心。
            root.position.sub(center);
            root.updateMatrixWorld(true);
            const initialQuaternion = root.quaternion.clone();
            scene.add(root);

            camera.aspect = Math.max(mount.clientWidth, 1) / Math.max(mount.clientHeight, 1);
            const verticalFov = (camera.fov * Math.PI) / 180;
            const horizontalFov =
              2 * Math.atan(Math.tan(verticalFov / 2) * Math.max(camera.aspect, 0.05));
            const fitFov = Math.min(verticalFov, horizontalFov);
            const distance = (radius / Math.sin(fitFov / 2)) * 1.02;
            // 默认正视图：相机在 +X（转换后即原 LiTo 的前方），与输入图片一致。
            const home = new THREE.Vector3(1, 0, 0).multiplyScalar(distance);
            const minDistance = distance * 0.25;
            const maxDistance = distance * 4;
            const zoomTo = (nextDistance: number) => {
              const clamped = Math.min(Math.max(nextDistance, minDistance), maxDistance);
              const direction = camera.position.clone().normalize();
              camera.position.copy(direction.multiplyScalar(clamped));
              camera.lookAt(0, 0, 0);
              camera.updateProjectionMatrix();
              requestRender();
            };
            camera.position.copy(home);
            camera.near = Math.max(distance / 100, 0.001);
            camera.far = distance * 100;
            camera.lookAt(0, 0, 0);
            camera.updateProjectionMatrix();

            resetRef.current = () => {
              root.quaternion.copy(initialQuaternion);
              camera.position.copy(home);
              camera.lookAt(0, 0, 0);
              camera.updateProjectionMatrix();
              requestRender();
            };

            // 屏幕空间自由旋转：每次拖动把模型绕「相机右轴/上轴」旋转，
            // 不限制俯仰角、不带惯性，可转到任意方向与角度（含正上/正下/侧面）。
            let activePointer: number | null = null;
            let lastX = 0;
            let lastY = 0;
            const rotate = (dx: number, dy: number) => {
              const up = new THREE.Vector3(0, 1, 0)
                .applyQuaternion(camera.quaternion)
                .normalize();
              const right = new THREE.Vector3(1, 0, 0)
                .applyQuaternion(camera.quaternion)
                .normalize();
              const yaw = new THREE.Quaternion().setFromAxisAngle(up, dx * 0.008);
              const pitch = new THREE.Quaternion().setFromAxisAngle(right, dy * 0.008);
              root.quaternion.premultiply(pitch.multiply(yaw)).normalize();
              requestRender();
            };
            const onPointerDown = (event: PointerEvent) => {
              if (event.button !== 0 && event.pointerType === "mouse") return;
              activePointer = event.pointerId;
              lastX = event.clientX;
              lastY = event.clientY;
              canvas.setPointerCapture(event.pointerId);
              canvas.style.cursor = "grabbing";
              event.preventDefault();
            };
            const onPointerMove = (event: PointerEvent) => {
              if (event.pointerId !== activePointer) return;
              const dx = event.clientX - lastX;
              const dy = event.clientY - lastY;
              lastX = event.clientX;
              lastY = event.clientY;
              if (dx || dy) rotate(dx, dy);
            };
            const endPointer = (event: PointerEvent) => {
              if (event.pointerId !== activePointer) return;
              activePointer = null;
              if (canvas.hasPointerCapture(event.pointerId)) {
                canvas.releasePointerCapture(event.pointerId);
              }
              canvas.style.cursor = "grab";
            };
            const onWheel = (event: WheelEvent) => {
              event.preventDefault();
              const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
              const sensitivity = event.ctrlKey ? 0.01 : 0.0015;
              const next =
                camera.position.length() * Math.exp(event.deltaY * unit * sensitivity);
              zoomTo(next);
            };
            canvas.addEventListener("pointerdown", onPointerDown);
            canvas.addEventListener("pointermove", onPointerMove);
            canvas.addEventListener("pointerup", endPointer);
            canvas.addEventListener("pointercancel", endPointer);
            canvas.addEventListener("lostpointercapture", endPointer);
            canvas.addEventListener("wheel", onWheel, { passive: false });
            cleanupInput = () => {
              canvas.removeEventListener("pointerdown", onPointerDown);
              canvas.removeEventListener("pointermove", onPointerMove);
              canvas.removeEventListener("pointerup", endPointer);
              canvas.removeEventListener("pointercancel", endPointer);
              canvas.removeEventListener("lostpointercapture", endPointer);
              canvas.removeEventListener("wheel", onWheel);
            };

            requestRender();
            setPhase("ready");
          },
          undefined,
          (loadError) => {
            if (disposed) return;
            const message =
              loadError instanceof Error
                ? loadError.message
                : typeof loadError === "string"
                  ? loadError
                  : "";
            setError(message || null);
            setPhase("error");
          },
        );
      } catch (caught) {
        if (disposed) return;
        setError(caught instanceof Error ? caught.message : String(caught));
        setPhase("error");
      }
    })();

    return cleanup;
  }, [path, visible, t]);

  return (
    <div
      ref={hostRef}
      className={cx("relative overflow-hidden bg-well", className)}
      title={
        phase === "error"
          ? `${t("chat.model3dPreviewFailed")}${error ? `: ${error}` : ""}`
          : undefined
      }
    >
      <div ref={mountRef} className="absolute inset-0" />
      {phase === "loading" ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 text-[11px] text-ink3">
          <Icon name="layers" size={14} />
          {t("chat.model3dLoading")}
        </div>
      ) : null}
      {phase === "error" ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-1.5 px-4 text-center text-[11px] text-ink3">
          <Icon name="layers" size={16} />
          <span>{t("chat.model3dPreviewFailed")}</span>
        </div>
      ) : null}
      {phase === "ready" ? (
        <>
          <div className="pointer-events-none absolute bottom-2 left-3 z-10 text-[10px] text-ink3">
            {t("chat.model3dRotateHint")}
          </div>
          <button
            type="button"
            onClick={() => resetRef.current?.()}
            className="absolute right-2 top-2 z-10 inline-flex items-center gap-1 rounded-full border border-line bg-surface/85 px-2 py-1 text-[10px] text-ink2 backdrop-blur transition-colors hover:text-ink"
          >
            <Icon name="refresh" size={10} />
            {t("chat.model3dReset")}
          </button>
        </>
      ) : null}
    </div>
  );
}
