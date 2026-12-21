import test from "node:test";
import assert from "node:assert/strict";
import { readRobot, pose, cloud, moved, valueOf, SAMPLE_ARM } from "../lib/urdf.mjs";
import { inspect } from "../lib/inspect.mjs";

const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why}: ${a} is not ${b}`);
const tip = (robot, values, link = "hand") => moved(pose(robot, values).get(link), [0, 0, 0]);
const robotOf = (body) => readRobot(`<robot name="r">${body}</robot>`);
const link = (name) => `<link name="${name}"/>`;
const joint = (name, parent, child, more = "", type = "fixed") => `<joint name="${name}" type="${type}"><parent link="${parent}"/><child link="${child}"/>${more}</joint>`;

test("the sample arm reads as one robot", () => {
  const r = readRobot(SAMPLE_ARM);
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(r.name, "sample_arm");
  assert.equal(r.root, "base");
  assert.equal(r.links.length, 8);
  assert.equal(r.joints.length, 7);
  assert.equal(r.moving, 6, "the mirrored finger follows the other one, so it is not counted");
  assert.equal(r.links.find((l) => l.name === "upper_arm").shapes.length, 2);
});

test("every part is where its joints put it", () => {
  const r = readRobot(SAMPLE_ARM);
  // straight up at rest: the heights of the joints add up
  const [x, y, z] = tip(r, {});
  near(x, 0, "x"); near(y, 0, "y"); near(z, 0.06 + 0.14 + 0.36 + 0.3 + 0.11, "z");
  // the shoulder turned a quarter about y lays the arm along x
  const laid = tip(r, { shoulder_lift: Math.PI / 2 });
  near(laid[0], 0.36 + 0.3 + 0.11, "x laid"); near(laid[2], 0.06 + 0.14, "z laid");
  // then the base turned a quarter about z brings it along y
  const swung = tip(r, { shoulder_lift: Math.PI / 2, turn: Math.PI / 2 });
  near(swung[0], 0, "x swung"); near(swung[1], 0.36 + 0.3 + 0.11, "y swung");
  // a value past its limit is held at the limit
  assert.equal(valueOf(r, r.joints.find((j) => j.name === "elbow"), { elbow: 9 }), 2.3);
  // the finger slides, and its mirror follows the other way
  const left = tip(r, { grip: 0.03 }, "finger_left"), right = tip(r, { grip: 0.03 }, "finger_right");
  near(left[0], -0.062 + 0.03, "left finger"); near(right[0], 0.062 - 0.03, "right finger");
});

test("a rotation written as roll pitch yaw is applied in that order", () => {
  const r = robotOf(link("a") + link("b") + joint("j", "a", "b", `<origin xyz="1 0 0" rpy="0 0 ${Math.PI / 2}"/>`));
  const p = moved(pose(r).get("b"), [1, 0, 0]);
  near(p[0], 1, "x"); near(p[1], 1, "y"); near(p[2], 0, "z");
});

test("the dots sit on the parts, all of them finite", () => {
  const r = readRobot(SAMPLE_ARM), dots = cloud(r, 4000);
  let surface = 0, rings = 0;
  for (const [name, list] of dots) {
    assert.ok(r.links.some((l) => l.name === name));
    assert.equal(list.length % 4, 0);
    for (let i = 0; i < list.length; i += 4) { assert.ok(Number.isFinite(list[i] + list[i + 1] + list[i + 2])); if (list[i + 3] === 0) surface++; if (list[i + 3] === 2) rings++; }
  }
  assert.ok(surface > 2500 && surface < 9000, "about the number asked for, got " + surface);
  assert.equal(rings, 7 * 22, "a ring for each joint that moves");
  // a dot of the shoulder cylinder is on its wall
  const s = dots.get("shoulder");
  assert.ok([...Array(s.length / 4).keys()].some((i) => s[i * 4 + 3] === 0 && Math.abs(Math.hypot(s[i * 4], s[i * 4 + 1]) - 0.075) < 1e-6));
});

test("a file that is not one robot is refused, with the reason", () => {
  const why = (r) => { assert.equal(r.ok, false); return r.problems.join(" "); };
  assert.match(why(readRobot("<model/>")), /starts with <robot>/);
  assert.match(why(readRobot("<robot><link name='a'>")), /does not close/);
  assert.match(why(robotOf("")), /no link/);
  assert.match(why(robotOf(link("a") + link("a"))), /Two links are named "a"/);
  assert.match(why(robotOf(link("a") + link("b"))), /2 links hang from nothing/);
  assert.match(why(robotOf(link("a") + joint("j", "a", "ghost"))), /"ghost", which is not a link/);
  assert.match(why(robotOf(link("a") + link("b") + joint("j", "a", "b") + joint("k", "b", "a"))), /loop/);
  assert.match(why(robotOf(link("a") + link("b") + link("c") + joint("j", "a", "c") + joint("k", "b", "c"))), /hangs from two joints/);
  assert.match(why(robotOf(link("a") + link("b") + joint("j", "a", "b", "", "hinge"))), /type "hinge"/);
  assert.match(why(robotOf(link("a") + link("b") + joint("j", "a", "b", '<origin xyz="1 two 3"/>'))), /does not read as 3 numbers/);
  assert.match(why(robotOf(link("a") + link("b") + joint("j", "a", "b", '<axis xyz="0 0 0"/>', "revolute"))), /axis of "j" is 0 0 0/);
  assert.match(why(robotOf('<link name="a"><visual><geometry><box size="1 0 1"/></geometry></visual></link>')), /three sizes above zero/);
  assert.match(why(readRobot("x".repeat(2_000_001))), /too large/);
});

test("a mesh is counted and left out, the robot still reads", () => {
  const r = robotOf('<link name="a"><visual><geometry><mesh filename="package://x/a.stl"/></geometry></visual></link>' + link("b") + joint("j", "a", "b", '<origin xyz="0 0 0.4"/><axis xyz="0 0 1"/><limit lower="-1" upper="1"/>', "revolute"));
  assert.equal(r.ok, true); assert.equal(r.meshes, 1); assert.equal(r.moving, 1);
  const dots = cloud(r);
  assert.ok(dots.get("a").length > 0, "the line to the joint is drawn");
  assert.ok(dots.get("b").length > 0, "the ring of the joint is drawn");
});

test("the automatic checks read a URDF the same way", () => {
  const of = (text) => inspect({ name: "arm.urdf", bytes: new TextEncoder().encode(text) });
  const good = of(SAMPLE_ARM);
  assert.equal(good.passed, true);
  assert.match(good.checks.find((c) => c.check === "The robot holds together").detail, /8 links · 7 joints · 6 that move · base "base"/);
  const broken = of(`<robot name="r">${link("a")}${link("b")}</robot>`);
  assert.equal(broken.passed, false);
  assert.match(broken.checks.find((c) => !c.ok).detail, /hang from nothing/);
});
