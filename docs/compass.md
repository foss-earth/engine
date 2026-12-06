# Compass

Two drawings share one control, Interface → Compass (`visualization.compass.mode`). Horizon is the
default. Legacy is the compass on the ground. There is no off position: one of them is always
drawn. The toolbar's north button is neither of them. On the globe it resets heading to north and
pitch to look down. Inside a spherical image it turns that view to face north, level, and
leaves the globe camera alone. It stays in the bar when the view is fitted.

`visualization.compass.heightOffset` is still Controls → Camera. It moves the orbit target, which
is the point the camera turns about, whether or not the ground compass is the drawing on screen.
See [compass-height-model.md](compass-height-model.md).

## Horizon

`horizonCompassPlacements` in `src/visualization/horizonPlacement.ts` puts N, E, S and W just above
the earth's limb, as seen from the camera.

By default the horizon is the tangent to the WGS84 ellipsoid (`WGS84_A` equatorial, `WGS84_B`
polar), solved by scaling `z` by `WGS84_A / WGS84_B` onto the equatorial sphere and mapping the
tangent back; when a caller supplies `radiusMeters`, both axes use that sphere radius. Geographic
north and east at the camera are projected onto the plane perpendicular to the geocentric up. Each
horizon letter's baseline sits `HORIZON_COMPASS_LIFT` (1.4°) above that tangent, and the letter is
`HORIZON_COMPASS_ANGULAR_SIZE` (2.6°) tall, so its world size grows with distance and it keeps the
same size on screen.

When a geographic pole is above the geometric horizon (the camera lies on the pole's side of its
tangent plane `z = ±WGS84_B`, or `±radiusMeters` for a sphere), N or S locks onto that pole instead
of continuing past it onto the far limb. Using the WGS84 polar radius (`WGS84_B`) for both the
ellipsoid horizon and the pole prevents a 21.4 km polar offset, keeps low-altitude polar views
outside the surface, and makes the horizon tangent meet the pole continuously at `z = ±WGS84_B`.
As the pole rises from the limb to 12° viewing elevation, the limb lift eases to zero so the letter
settles smoothly onto the pole ray. Once settling, the billboard is pulled slightly toward the
camera along that ray (enough to clear the tangent plane against arbitrary billboard roll, with a
5% depth bias once locked) while scaling `sizeMeters` with distance, so its apparent bearing and
angular size stay unchanged without clipping into the surface or polar ice, and `maxDistanceMeters`
still applies cleanly. E, W and the opposite pole stay on the horizon; directly over a pole they
use a stable tangent frame.

A camera inside the ellipsoid, which happens if the eye is clipped into the ground, gets the same
letters on a short ring in the local sky rather than a tangent that does not exist.

The letters are billboards in the same rendering group as the terrain, so the earth hides the ones
behind it and a mountain can cover one. They are not a screen overlay: looking straight down from
street level leaves the horizon outside the view, and the letters leave with it. They show when the
limb or a visible pole is in frame, including a view of the whole earth.

N is red (`#ef4444`). E, S and W are white. Each texture is stroked and then filled. A stroke drawn
after the fill covered the letter, and on the limb they read as faint gray. The dark stroke is the
halo; the fill stays the letter.

### Hosts with a floating origin or a nearer far clip

`createOrbitCompass` accepts `OrbitCompassPorts.ecefToScene(position)` for horizon letters.
The camera passed to `update` stays in ECEF metres; the callback converts each letter's ECEF
position into the host's scene coordinates. It runs on every update, even when the ECEF eye has
not moved, because the host's scene frame may have moved. Change detection compares the converted
positions. Legacy mode keeps its existing ECEF drawing.

Convert the positions rather than parenting billboard meshes to a rotated world node. Babylon's
default billboards ignore the parent's rotation when placing their local translation, which puts
ECEF letters in the wrong place in an east/up/south flight scene.

`horizonMaxDistanceMeters` limits the drawing distance. The corresponding pure placement option is
`maxDistanceMeters`. Both are optional: absent a limit, the original horizon distance is used.
The geometric horizon still determines the bearing; drawing distance and letter size shrink
together, preserving apparent position and size. A host can supply a getter based on its active
camera's far clip. 0SFS uses 80% of that clip, leaving room for the letter above its baseline.

The 0SFS adapter is `fly/src/flight/hud/flightCompass.ts`. It owns conversion between ECEF and its
floating scene frame, refreshes the active camera's parents before reading its position, and
destroys its compass with the flight session. See the flight app's `docs/sky-indicators.md`.

## Legacy

The ground compass is the ring, the east-west line, the south-to-center line, the red needle, and
the four letters around the orbit target. Its size is two ranges, radius and camera distance, shown
in Interface → Compass only while Legacy is selected. The letter-size control is there too.

The radius runs from its smallest to its largest across the distance range, then stays at the end
it has reached. The defaults keep the old proportion, 3.5% of camera distance: the smallest radius
is 8,000 m and the largest is 240,000 m, so the distance range is those divided by 0.035. A saved
`visualization.compass.radius` or `visualization.compass.distance` replaces that default. Reset the
setting to pick up 8,000 m. The old `foss-earth.compass-scale-defaults` blob migrates once; keys
already stored under `visualization.compass.minRadius` or `visualization.compass.radiusScale` do not.

The center lines fade with camera distance, across the nearer half of the near distance, and are
gone inside that. They used to fade by comparing the unclamped radius with the smallest radius.
Once the radius is interpolated between two distances, that unclamped value does not fall to zero
as the camera comes in, so a larger minimum (8,000 m) left the center visible up close. Fade in
distance, not in that extrapolated radius.

The letters use the unclamped proportional radius, `camera distance × radius scale × letter size`,
and they update when the zoom changes even while the ring is clamped. A letter sized from the
clamped radius stays a fixed size in the world and shrinks on screen as the camera pulls back.
Their world size is capped at 5,000,000 m.

## North button

The N on the bottom-left toolbar is themed in `toolbar` (`src/styles/toolbar.css`), not by the
compass mode. The SVG text is `currentColor`, and the stylesheet sets the fill: white in the dark
theme, `#0f172a` in the light theme. The red triangle stays `#ef4444`. An inline fill on the text
would ignore the theme.
