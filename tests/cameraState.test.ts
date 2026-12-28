import { describe, expect, it, vi } from "vitest";
import { Vector3 } from "@babylonjs/core";
import type { GeospatialCamera } from "@babylonjs/core";
import { DEG_TO_RAD, ecefToGeodetic, geodeticToEcef } from "../src/camera/cameraMath.js";
import { CameraController, DEFAULT_EYE_CONTACT, MIN_ZOOM_METERS } from "../src/babylon/cameraState.js";

function createCamera(latDeg: number, lonDeg: number, heightMeters: number, radius = 600): GeospatialCamera {
  const center = geodeticToEcef(latDeg * DEG_TO_RAD, lonDeg * DEG_TO_RAD, heightMeters);
  return {
    center: new Vector3(center.x, center.y, center.z),
    yaw: 0,
    pitch: 0,
    radius,
    fov: 0.8,
  } as GeospatialCamera;
}

function centerHeight(camera: GeospatialCamera): number {
  return ecefToGeodetic(camera.center.x, camera.center.y, camera.center.z).altMeters;
}

describe("CameraController orbit target height", () => {
  /** These tests are the ground-following path, which Safe space replaces while it is on. */
  function followGround(camera: GeospatialCamera, nowMs: () => number = () => performance.now()): CameraController {
    const controller = new CameraController(camera, { nowMs, hasPickablePointAt: () => false });
    controller.setEyeContact({ ...DEFAULT_EYE_CONTACT, enabled: false });
    return controller;
  }

  it("moves the camera orbit center to resolved surface height plus initial offset", () => {
    const camera = createCamera(44.977753, -93.265011, 0);
    const controller = followGround(camera);

    controller.configureOrbitTargetHeight({
      resolveSurfaceHeightMeters: () => 264,
      initialOffsetMeters: 1_000,
    });

    expect(centerHeight(camera)).toBeCloseTo(1_264, 1);
  });

  it("lowers orbit target offset instead of zooming past the minimum radius", () => {
    const camera = createCamera(44.977753, -93.265011, 0, MIN_ZOOM_METERS);
    const controller = followGround(camera);
    controller.configureOrbitTargetHeight({
      resolveSurfaceHeightMeters: () => 264,
      initialOffsetMeters: 1_000,
    });

    controller.zoomBy(0.5);

    expect(camera.radius).toBe(MIN_ZOOM_METERS);
    expect(centerHeight(camera)).toBeGreaterThan(264);
    expect(centerHeight(camera)).toBeLessThan(1_264);

    controller.zoomBy(0.5);
    controller.zoomBy(0.5);

    expect(camera.radius).toBe(MIN_ZOOM_METERS);
    expect(centerHeight(camera)).toBeCloseTo(264, 1);
  });

  it("lowers a raised target by camera.orbitTargetZoomStep for each e-fold of zoom", () => {
    const camera = createCamera(44.977753, -93.265011, 0, MIN_ZOOM_METERS);
    const controller = followGround(camera);
    controller.configureOrbitTargetHeight({ resolveSurfaceHeightMeters: () => 264, initialOffsetMeters: 1_000 });
    controller.setGroundFollow({ ...controller.getGroundFollow(), zoomStepMeters: 100 });

    controller.zoomBy(0.5);
    expect(centerHeight(camera)).toBeCloseTo(1_264 - Math.LN2 * 100, 1);
  });

  it("preserves orbit center height while panning across changing city heights", () => {
    let surfaceHeightMeters = 264;
    const camera = createCamera(44.977753, -93.265011, 0, 80);
    const controller = followGround(camera);
    controller.configureOrbitTargetHeight({
      resolveSurfaceHeightMeters: () => surfaceHeightMeters,
      initialOffsetMeters: 1_000,
    });
    const initialHeight = centerHeight(camera);

    surfaceHeightMeters = 420;
    controller.panBy(12, 8, 800);

    expect(centerHeight(camera)).toBeCloseTo(initialHeight, 1);
  });

  it("keeps a view set before its terrain arrived on the ground the map shows until it is moved", () => {
    let surface: number | null = null, now = 0;
    const camera = createCamera(44.977753, -93.265011, 0);
    const controller = followGround(camera, () => now);
    controller.configureOrbitTargetHeight({ resolveSurfaceHeightMeters: () => surface, initialOffsetMeters: 3 });
    expect(centerHeight(camera)).toBeCloseTo(0, 1);
    expect(controller.settleOnGround(1)).toBe(false);

    // Placed before any ground was known: straight onto the first there is, a tile still flat.
    surface = 0;
    expect(controller.settleOnGround(2)).toBe(true);
    expect(centerHeight(camera)).toBeCloseTo(3, 1);
    // An unchanged surface is not looked up again.
    surface = 255;
    expect(controller.settleOnGround(2)).toBe(false);
    // Its terrain: at the ground following's speed, a frame at a time.
    now = 100;
    expect(controller.settleOnGround(3)).toBe(true);
    expect(centerHeight(camera)).toBeCloseTo(19, 1);
    for (let frame = 0; frame < 20; frame++) { now += 100; controller.settleOnGround(3); }
    expect(centerHeight(camera)).toBeCloseTo(258, 1);
    expect(controller.settleOnGround(3)).toBe(false);
    expect(camera.radius).toBe(600);

    // Moved, it is the person's view: the ground under it is followed as they move it, not at rest.
    controller.orbitBy(0, 5);
    surface = 300;
    expect(controller.settleOnGround(4)).toBe(false);
    expect(centerHeight(camera)).toBeLessThan(270);
  });

  it("puts a resting target straight onto ground that came up past the eye", () => {
    let surface = 0;
    const camera = createCamera(44.977753, -93.265011, 0, 200);
    const controller = followGround(camera);
    controller.configureOrbitTargetHeight({ resolveSurfaceHeightMeters: () => surface });

    surface = 255;
    expect(controller.settleOnGround(2)).toBe(true);
    expect(centerHeight(camera)).toBeCloseTo(255, 1);
  });

  it("puts a target placed before any ground was known onto it once, even after the view was moved", () => {
    let surface: number | null = null;
    const camera = createCamera(44.977753, -93.265011, 0);
    const controller = followGround(camera);
    controller.configureOrbitTargetHeight({ resolveSurfaceHeightMeters: () => surface });
    controller.orbitBy(0, 5);

    surface = 255;
    expect(controller.settleOnGround(1)).toBe(true);
    expect(centerHeight(camera)).toBeCloseTo(255, 1);
    surface = 300;
    expect(controller.settleOnGround(2)).toBe(false);
  });

  it("starts a view set over another point on the ground there", () => {
    let surface = 255;
    const camera = createCamera(44.977753, -93.265011, 0);
    const controller = followGround(camera);
    controller.configureOrbitTargetHeight({ resolveSurfaceHeightMeters: () => surface });

    surface = 1_609;
    controller.setViewState({ latDeg: 39.7392, lonDeg: -104.9903 });
    expect(centerHeight(camera)).toBeCloseTo(1_609, 1);
  });

  it("leaves a tracked point's height to the point", () => {
    let surface: number | null = null;
    const camera = createCamera(44.977753, -93.265011, 0);
    const controller = followGround(camera);
    controller.configureOrbitTargetHeight({ resolveSurfaceHeightMeters: () => surface });
    controller.setCenterFollowsGround(false);

    surface = 255;
    expect(controller.settleOnGround()).toBe(false);
    expect(centerHeight(camera)).toBeCloseTo(0, 1);
  });

  it("preserves orbit center height while orbiting", () => {
    let surfaceHeightMeters = 264;
    const camera = createCamera(44.977753, -93.265011, 0, 80);
    const controller = followGround(camera);
    controller.configureOrbitTargetHeight({
      resolveSurfaceHeightMeters: () => surfaceHeightMeters,
      initialOffsetMeters: 1_000,
    });
    const initialHeight = centerHeight(camera);

    surfaceHeightMeters = 420;
    controller.orbitBy(4, 7);

    expect(centerHeight(camera)).toBeCloseTo(initialHeight, 1);
  });
});

describe("CameraController eye contact", () => {
  function rig(radius = 80) {
    let now = 0;
    let surface = 200;
    const camera = createCamera(44.977753, -93.265011, 0, radius);
    const controller = new CameraController(camera, { nowMs: () => now, hasPickablePointAt: () => false });
    controller.setEyeContact({ ...DEFAULT_EYE_CONTACT, enabled: false });
    controller.configureOrbitTargetHeight({ resolveSurfaceHeightMeters: () => surface });
    const contact = { ...DEFAULT_EYE_CONTACT, enabled: true };
    return {
      camera, controller, contact,
      get surface() { return surface; },
      set surface(next: number) { surface = next; },
      at(ms: number) { now = ms; },
    };
  }

  it.each([
    { minQuality: 14, quality: 4, pending: true, rises: false },
    { minQuality: 14, quality: 14, pending: true, rises: true },
    { minQuality: 14, quality: 4, pending: false, rises: true },
    { minQuality: 0, quality: 4, pending: true, rises: true },
  ])("gates only coarse pending proximity terrain: %j", ({ minQuality, quality, pending, rises }) => {
    const view = rig(50);
    view.controller.setEyeContact(view.contact);
    view.surface = 400;
    const sample = vi.fn(() => ({ heightMeters: 400, quality, point: { x: 0, y: 0, z: 0 },
      normal: { x: 0, y: 0, z: 1 }, meshId: "ground", revision: 1, distanceMeters: 1 }));
    view.controller.setEyeContactSurface({ sample, minQuality: () => minQuality, pending: () => pending });
    const before = centerHeight(view.camera);
    view.at(100);
    view.controller.stepEyeContact();
    expect(centerHeight(view.camera) > before + 0.01).toBe(rises);
    expect(sample).toHaveBeenCalledTimes(minQuality > 0 ? 1 : 0);
  });

  it("keeps its altitude while panning over a hill or a valley", () => {
    const view = rig();
    view.controller.setEyeContact(view.contact);
    const height = centerHeight(view.camera);

    view.surface = 250;
    view.at(1000);
    view.controller.panBy(12, 8, 800);
    view.controller.stepEyeContact();
    expect(centerHeight(view.camera)).toBeCloseTo(height, 1);

    view.surface = 40;
    view.at(2000);
    view.controller.panBy(12, 8, 800);
    view.controller.stepEyeContact();
    expect(centerHeight(view.camera)).toBeCloseTo(height, 1);
  });

  it("still follows the ground across a pan while eye contact is off", () => {
    const view = rig();
    view.controller.setEyeContact({ ...view.contact, enabled: false });
    const height = centerHeight(view.camera);
    view.surface = 400;
    view.at(1000);
    view.controller.panBy(12, 8, 800);
    // 160 m/s for the 100 ms a step may cover: toward the hill, not onto it at once.
    expect(centerHeight(view.camera)).toBeCloseTo(height + 16, 0);
  });

  it("pushes the eye up while it is inside the ground, by much less than the penetration", () => {
    const view = rig(50);
    view.controller.setEyeContact({ ...view.contact, maxAccelerationMetersPerSecondSquared: 30, clearanceMeters: 2 });
    view.surface = 400;
    const before = centerHeight(view.camera);
    view.at(100);
    expect(view.controller.stepEyeContact()).toBe(true);
    const rose = centerHeight(view.camera) - before;
    expect(rose).toBeGreaterThan(0.2);
    expect(rose).toBeLessThan(0.5);
  });

  it("adds only a small speed for one frame of ground that then disappears", () => {
    const view = rig(80);
    view.controller.setEyeContact({ ...view.contact, maxAccelerationMetersPerSecondSquared: 30, clearanceMeters: 2 });
    const before = centerHeight(view.camera);
    view.surface = 5_000;
    view.at(16);
    view.controller.stepEyeContact();
    view.surface = 0;
    for (let frame = 0; frame < 30; frame += 1) {
      view.at(16 + (frame + 1) * 16);
      view.controller.stepEyeContact();
    }
    expect(centerHeight(view.camera) - before).toBeLessThan(0.2);
  });

  it("does not pull the camera down when the ground falls away", () => {
    const view = rig();
    view.controller.setEyeContact(view.contact);
    const height = centerHeight(view.camera);
    view.surface = 0;
    for (let frame = 1; frame <= 10; frame += 1) {
      view.at(frame * 100);
      view.controller.stepEyeContact();
    }
    expect(centerHeight(view.camera)).toBeCloseTo(height, 2);
  });

  it("does not snap a resting view onto ground that rose past the eye", () => {
    const view = rig(200);
    view.controller.setEyeContact(view.contact);
    const height = centerHeight(view.camera);
    view.surface = 1_000;
    expect(view.controller.settleOnGround(2)).toBe(false);
    expect(centerHeight(view.camera)).toBeCloseTo(height, 1);
  });

  it("keeps altitude while zooming, and still places a view set over a point on the ground there", () => {
    const view = rig();
    view.controller.setEyeContact(view.contact);
    const height = centerHeight(view.camera);
    view.surface = 900;
    view.controller.zoomBy(0.5);
    expect(centerHeight(view.camera)).toBeCloseTo(height, 1);
    expect(view.camera.radius).toBeLessThan(80);

    view.controller.setViewState({ latDeg: 39.7392, lonDeg: -104.9903 });
    expect(centerHeight(view.camera)).toBeCloseTo(900, 1);
  });

  it("follows the ground again from where it is once eye contact is turned off", () => {
    const view = rig();
    view.controller.setEyeContact(view.contact);
    view.surface = 400;
    view.at(1000);
    view.controller.panBy(12, 8, 800);
    const held = centerHeight(view.camera);
    view.at(1000);
    view.controller.setEyeContact({ ...view.contact, enabled: false });
    view.at(2000);
    view.controller.panBy(12, 8, 800);
    expect(centerHeight(view.camera)).toBeCloseTo(held + 16, 0);
  });

  it("leaves mesh collision as it found it", () => {
    const view = rig(50);
    view.camera.checkCollisions = true;
    view.controller.setEyeContact(view.contact);
    view.surface = 400;
    view.at(100);
    view.controller.stepEyeContact();
    expect(view.camera.checkCollisions).toBe(true);
  });
});

describe("CameraController after a view handed back nearer than the zoom limit", () => {
  function nearCamera(radius: number): GeospatialCamera {
    return Object.assign(createCamera(44.977753, -93.265011, 0, radius), { limits: { radiusMin: MIN_ZOOM_METERS, radiusMax: 1e8 } });
  }

  it("lets it come as near as allowed and no nearer, until it is out past the limit", () => {
    const camera = nearCamera(8);
    const controller = new CameraController(camera, { nowMs: () => performance.now(), hasPickablePointAt: () => false });
    controller.allowNearer(6);
    expect(controller.zoomMinMeters()).toBe(6);
    expect(camera.limits.radiusMin).toBe(6);
    controller.zoomBy(0.5);
    expect(camera.radius).toBe(6);
    controller.zoomBy(2);
    expect(camera.radius).toBe(12);
    // Back in again, still as near as allowed.
    controller.zoomBy(0.25);
    expect(camera.radius).toBe(6);
    // Out past the limit, the limit holds again.
    controller.zoomBy(10);
    expect(camera.radius).toBe(60);
    expect(controller.zoomMinMeters()).toBe(MIN_ZOOM_METERS);
    expect(camera.limits.radiusMin).toBe(MIN_ZOOM_METERS);
    controller.zoomBy(0.1);
    expect(camera.radius).toBe(MIN_ZOOM_METERS);
  });

  it("needs nothing for a view at or beyond the limit", () => {
    const camera = nearCamera(40);
    const controller = new CameraController(camera, { nowMs: () => performance.now(), hasPickablePointAt: () => false });
    controller.allowNearer(30);
    expect(controller.zoomMinMeters()).toBe(MIN_ZOOM_METERS);
  });

  it("says where the orbit target sits over a point, once the ground there is known", () => {
    const controller = new CameraController(nearCamera(40), { nowMs: () => performance.now(), hasPickablePointAt: () => false });
    expect(controller.orbitTargetHeightAt(44.97, -93.26)).toBeNull();
    controller.configureOrbitTargetHeight({ resolveSurfaceHeightMeters: () => 264, initialOffsetMeters: 3 });
    expect(controller.orbitTargetHeightAt(44.97, -93.26)).toBe(267);
  });
});

describe("CameraController eye clearance safety guard", () => {
  function eyeAlt(camera: GeospatialCamera, controller: CameraController): number {
    const pose = controller.getPose();
    return ecefToGeodetic(pose.eye[0], pose.eye[1], pose.eye[2]).altMeters;
  }

  it("lifts minimally on a 6 m late terrain rise with 15 m Safe space clearance (21 m deficit) while preserving anchor/heading/pitch/range", () => {
    const camera = createCamera(44.977753, -93.265011, 0, 100);
    const controller = new CameraController(camera, { nowMs: () => 0, hasPickablePointAt: () => false });
    controller.setEyeContact({ ...DEFAULT_EYE_CONTACT, enabled: true, clearanceMeters: 15 });
    const before = controller.getViewState();
    const result = controller.ensureEyeClearance(106); // eye at 100 m, ground at 106 m -> 21 m deficit
    expect(result.lifted).toBe(true);
    expect(result.liftMeters).toBeCloseTo(21, 1);
    expect(result.clearanceMeters).toBeCloseTo(15, 1);
    expect(eyeAlt(camera, controller)).toBeCloseTo(121, 1);

    const after = controller.getViewState();
    expect(after.latDeg).toBeCloseTo(before.latDeg, 5);
    expect(after.lonDeg).toBeCloseTo(before.lonDeg, 5);
    expect(after.headingDeg).toBeCloseTo(before.headingDeg, 5);
    expect(after.pitchDeg).toBeCloseTo(before.pitchDeg, 5);
    expect(after.zoomMeters).toBeCloseTo(before.zoomMeters, 5);
  });

  it("respects near plane and numerical tolerance even when Safe space is disabled", () => {
    const camera = Object.assign(createCamera(44.977753, -93.265011, 0, 100), { minZ: 2 });
    const controller = new CameraController(camera, { nowMs: () => 0, hasPickablePointAt: () => false });
    controller.setEyeContact({ ...DEFAULT_EYE_CONTACT, enabled: false });
    expect(controller.requiredEyeClearanceMeters()).toBeCloseTo(2.5, 4);
    const result = controller.ensureEyeClearance(99); // clearance 1 m < 2.5 m
    expect(result.lifted).toBe(true);
    expect(result.liftMeters).toBeCloseTo(1.5, 2);
    expect(result.clearanceMeters).toBeCloseTo(2.5, 2);
  });

  it("guards late terrain rises on revision change while preserving smooth Safe space follow during ordinary motion", () => {
    let ground = 0;
    const camera = createCamera(44.977753, -93.265011, 0, 100);
    const controller = new CameraController(camera, { nowMs: () => 0, hasPickablePointAt: () => false });
    controller.setEyeContact({ ...DEFAULT_EYE_CONTACT, enabled: true, clearanceMeters: 15 });
    controller.configureOrbitTargetHeight({ resolveSurfaceHeightMeters: () => ground });

    // Initial baseline at revision 1: eye at 100 m over 0 m ground.
    expect(controller.guardEyeAboveGround(1).lifted).toBe(false);

    // Distant tile changes revision 2; eye is at 25 m (min zoom), ground is 15 m -> 10 m clearance (above near plane, inside 15 m Safe space).
    ground = 0;
    controller.setViewState({ zoomMeters: 25 });
    expect(controller.guardEyeAboveGround(2).lifted).toBe(false);

    // Late terrain rises on revision 3 past the clearance floor under the eye (ground 0 -> 31 m while eye at 25 m -> 21 m deficit).
    ground = 31;
    const lifted = controller.guardEyeAboveGround(3);
    expect(lifted.lifted).toBe(true);
    expect(lifted.liftMeters).toBeCloseTo(21, 1);
    expect(eyeAlt(camera, controller)).toBeCloseTo(46, 1);

    // Tracked point / external mode disables guard lift.
    controller.setCenterFollowsGround(false);
    ground = 200;
    expect(controller.guardEyeAboveGround(4).lifted).toBe(false);
  });

  it("lifts ground-following settleOnGround when a slope directly beneath the eye rises past near-plane clearance", () => {
    const camera = Object.assign(createCamera(0, 0, 0, 100), { minZ: 2 });
    camera.pitch = Math.PI / 4; // tilted so eye is south of center
    const controller = new CameraController(camera, { nowMs: () => 0, hasPickablePointAt: () => false });
    controller.setEyeContact({ ...DEFAULT_EYE_CONTACT, enabled: false });
    controller.configureOrbitTargetHeight({
      // Ground is 0 m at center (lat >= -0.0002), 80 m ridge under eye (lat < -0.0002).
      resolveSurfaceHeightMeters: (latDeg) => (latDeg < -0.0002 ? 80 : 0),
    });
    expect(controller.settleOnGround(1)).toBe(true);
    expect(eyeAlt(camera, controller)).toBeGreaterThanOrEqual(82.5 - 0.05);
  });
});
