// Limit only the displacement of an unobserved anchor in the image plane.
// The detector, pose filter, depth, spin and visibility clock stay independent.
const point = (pose, K) => [(K.fx * pose.t[0]) / pose.t[2], (K.fy * pose.t[1]) / pose.t[2]];

export function travelBudget(side, speed, partial) {
  // Use widths to adapt to distance and px/ms to adapt to motion. A fully
  // decoded last pose gives more room than an uncertain edge observation.
  const knee = Math.min(0.26 * side, 0.035 * side + 30 * speed);
  const cap = Math.min(
    (partial ? 0.48 : 0.54) * side,
    Math.max(0.16 * side, 0.1 * side + (partial ? 65 : 75) * speed)
  );
  return { knee, cap, side, speed };
}

export function limitedTravel(distance, { knee, cap }) {
  if (distance <= knee) return distance;
  const excess = distance - knee;
  return knee + excess / Math.hypot(1, excess / (cap - knee));
}

// A hidden turn and continued motion can have identical observations.
// If the forecast already agrees with the last measured speed, give up
// at most 7 ms of travel (at most 2.8% of a width) to reduce overrun.
// An implausibly fast first prediction increases the available braking
// distance. Freeze it for the gap so that a stopped pose cannot creep.
export function brakingRoom({ side, speed }, firstDistance, elapsed) {
  const excess = Math.max(0, firstDistance - speed * elapsed);
  return Math.max(0.5, Math.min(0.028 * side, 7 * speed)) + 2 * excess;
}

export function guardedTravel(distance, budget, room) {
  const reduction = distance - limitedTravel(distance, budget);
  const guarded = distance - room * Math.tanh(reduction / room);
  // Retain a smooth absolute bound for extreme extrapolations.
  return limitedTravel(guarded, { knee: 0.54 * budget.side, cap: 0.64 * budget.side });
}

export function createTravelLimit() {
  let last, previous, coast;
  return function constrain(filtered, K, stamp, hit, flow) {
    const { pose, state } = filtered;
    if (!pose || !Number.isFinite(stamp) || !(pose.t[2] > 0)) {
      last = previous = coast = null;
      return filtered;
    }
    const [x, y] = point(pose, K);
    if (state === 'tracking' || state === 'partial') {
      const id = hit?.id ?? last?.id;
      const dt = stamp - last?.stamp;
      const valid = last && last.id === id && dt >= 4 && dt <= 150;
      const side = hit?.side || (valid && last.side);
      const original = coast?.original;
      const resumed = original && id === last.id && dt > 0 && dt <= filtered.windowMs + 200;
      // The first observation after a gap must not seed a new velocity.
      previous = valid && !coast ? last : null;
      coast = null;
      const rate = previous ? Math.hypot(x - previous.x, y - previous.y) / dt : null;
      // Average two adjacent steps in camera time, not browser callback time.
      const speed =
        previous?.rate != null ? (previous.rate * previous.dt + rate * dt) / (previous.dt + dt) : rate;
      const budget =
        side > 0 && speed != null && !flow && !filtered.rapid
          ? travelBudget(side, speed, state === 'partial')
          : null;
      last = { x, y, id, stamp, dt, rate, side, budget };
      // Recovery can use the unlimited error to avoid a second penalty if
      // the marker continued straight. Never replace the earlier brake's hint.
      return resumed && !filtered.unbraked ? { ...filtered, unbraked: original } : filtered;
    }
    coast ??= {};
    if (!last?.budget || stamp <= last.stamp || !['predicted', 'fading'].includes(state))
      return filtered;
    const dx = x - last.x,
      dy = y - last.y;
    const distance = Math.hypot(dx, dy);
    coast.room ??= brakingRoom(last.budget, distance, stamp - last.stamp);
    const travel = guardedTravel(distance, last.budget, coast.room);
    if (travel >= distance) return filtered;
    coast.original = pose;
    const ratio = travel / distance,
      z = pose.t[2];
    const t = [((last.x + dx * ratio) * z) / K.fx, ((last.y + dy * ratio) * z) / K.fy, z];
    return { ...filtered, pose: { ...pose, t }, rangePx: distance - travel };
  };
}
