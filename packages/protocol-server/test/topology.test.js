import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planTopology, subnetsOf, interfacesEnv } from '../server/runs/topology.js';

const svcs = [
  { id: 'a', virtual: false, serves: [{ protocol: 'rest', port: 8080 }, { protocol: 'jsonrpc', port: 8080 }] },
  { id: 'b', virtual: true, serves: [{ protocol: 'rest', port: 9000 }] },
  { id: 'c', virtual: false, serves: [{ protocol: 'tcp', port: 5432 }] },
];

test('subnet allocation skips used ranges', () => {
  assert.equal(planTopology({ runId: 'r1', services: [] }).subnet, '10.231.0.0/20');
  const t = planTopology({ runId: 'r1', services: [], usedSubnets: ['10.231.0.0/20', '10.231.16.0/24'] });
  assert.equal(t.subnet, '10.231.32.0/20');
  assert.throws(() => planTopology({ runId: 'r', services: [], pool: '10.231.0.0/20', usedSubnets: ['10.231.0.0/24'] }), { code: 'topology-invalid' });
});

test('networks, IPs, names', () => {
  const t = planTopology({ runId: 'r1', services: svcs });
  assert.deepEqual(t.networks.map((n) => n.name), ['airsim_r1_ctl', 'airsim_r1_sim', 'airsim_r1_svc_a', 'airsim_r1_svc_c']);
  assert.equal(t.networks[0].subnet, '10.231.0.0/26');
  assert.equal(t.networks[1].gateway, '10.231.0.65');
  const a = t.services[0];
  assert.equal(a.networks.ctl.ip, '10.231.0.10');
  assert.equal(a.networks.sim.ip, '10.231.0.74');
  assert.equal(a.networks.svc.proxyIp, '10.231.0.130');
  assert.equal(a.networks.svc.targetIp, '10.231.0.131');
  assert.equal(a.containers.proxy, 'airsim_r1_a_proxy');
  assert.equal(a.containers.target, 'airsim_r1_a');
  assert.equal(t.driver.container, 'airsim_r1_driver');
  assert.equal(t.driver.sim.ip, '10.231.0.77');
  assert.equal(subnetsOf(t).length, 1 + 4);
});

test('aliases, virtual service, ingress', () => {
  const t = planTopology({ runId: 'r1', services: svcs });
  assert.deepEqual(t.services[0].proxyAliasesOnSvc, ['b', 'c']);
  assert.equal(t.services[0].targetAlias, 'target');
  assert.equal(t.services[1].networks.svc, undefined);
  assert.deepEqual(t.services[0].ingress, [{ port: 8080, mode: 'protocol' }]);
  assert.deepEqual(t.services[2].ingress, [{ port: 5432, mode: 'tcp' }]);
});

test('egress and peers', () => {
  const t = planTopology({ runId: 'r1', services: svcs });
  const a = t.services[0];
  assert.deepEqual(a.egress.map((e) => [e.port, e.mode]), [[5432, 'tcp'], [9000, 'protocol']]);
  assert.deepEqual(a.egress[1].destinations, [{ serviceId: 'b', simIp: '10.231.0.75', port: 9000 }]);
  assert.equal(a.peers['10.231.0.77'], 'driver');
  assert.equal(a.peers['10.231.0.75'], 'b');
  assert.equal(a.ctlGateway, '10.231.0.1');
  const nd = planTopology({ runId: 'r1', services: svcs, withDriver: false });
  assert.equal(nd.driver, null);
  const env = interfacesEnv(t.services[0], t);
  assert.deepEqual(JSON.parse(env.AIRSIM_SUBNETS), { ctl: '10.231.0.0/26', sim: '10.231.0.64/26', svc: '10.231.0.128/26' });
});

test('validation errors', () => {
  const many = Array.from({ length: 62 }, (_, i) => ({ id: `s${i}`, virtual: true, serves: [] }));
  assert.throws(() => planTopology({ runId: 'r', services: many }), { status: 422, code: 'topology-invalid' });
  const two = [
    { id: 'x', serves: [{ protocol: 'tcp', port: 1 }] },
    { id: 'y', serves: [{ protocol: 'tcp', port: 1 }] },
    { id: 'z', serves: [] },
  ];
  assert.throws(() => planTopology({ runId: 'r', services: two }), { code: 'topology-invalid' });
  const mixed = [
    { id: 'x', serves: [{ protocol: 'tcp', port: 1 }] },
    { id: 'y', serves: [{ protocol: 'http', port: 1 }] },
  ];
  assert.throws(() => planTopology({ runId: 'r', services: mixed }), { code: 'topology-invalid' });
});
