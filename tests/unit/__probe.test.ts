import * as THREE from "three";
import { describe, it } from "vitest";
import {
  FlightDynamics,
  createFlightState,
  type FlightConfig,
  type FlightInput,
  type FlightState
} from "../../src/aircraft/FlightDynamics";
import { ControlShaper } from "../../src/aircraft/ControlShaper";
import { getAircraftById } from "../../src/data/aircraft";
const spec = getAircraftById("f-22-raptor");
const DT=1/60;
const neutral: FlightInput = { pitch:0,roll:0,yaw:0,throttle:0,pitchTrim:0,brake:false,afterburner:false,directLaw:false };
function cruising(kt=300){ const s=createFlightState(spec,new THREE.Vector3(0,4000,0),0); s.landed=false; s.gearDown=false; s.throttle=0.85; s.velocity.set(0,0,1).applyQuaternion(s.orientation).multiplyScalar(kt/1.94384); return s; }
function hdg(s: FlightState){ const f=new THREE.Vector3(0,0,1).applyQuaternion(s.orientation); return (Math.atan2(f.x,f.z)*180/Math.PI+360)%360; }
function bankOf(s: FlightState){ const up=new THREE.Vector3(0,1,0).applyQuaternion(s.orientation);const r=new THREE.Vector3(1,0,0).applyQuaternion(s.orientation);return Math.atan2(-r.y,up.y)*180/Math.PI; }

describe("turn onset",()=>{ it("measures",()=>{
 for (const [label,direct] of [["ASSISTED",false],["DIRECT",true]] as [string,boolean][]) {
  const cfg:FlightConfig={law:"assisted",envelopeProtection:true,infiniteFuel:true,crashesEnabled:false};
  const d=new FlightDynamics(); const s=cruising(300); const shaper=new ControlShaper();
  const h0=hdg(s);
  console.log("=== "+label+" (right arrow held, keyboard shaping applied) ===");
  const marks=[0.1,0.25,0.5,0.75,1,1.5,2,3,4];
  let mi=0;
  for(let i=0;i<Math.round(4.2/DT);i++){
    const t=i*DT;
    // Same shaping the real InputManager applies to a held key.
    const roll = shaper.update("roll", 1, DT, false, direct?1:0).command;
    d.update(s,spec,{...neutral,throttle:0.85,roll,directLaw:direct},cfg,new THREE.Vector3(),0,DT);
    if(mi<marks.length && t>=marks[mi]){
      let dh=hdg(s)-h0; if(dh<-180)dh+=360; if(dh>180)dh-=360;
      console.log("  t="+marks[mi].toFixed(2)+"s  stick="+roll.toFixed(2)+"  bank="+bankOf(s).toFixed(0).padStart(4)+"deg  headingChange="+dh.toFixed(1).padStart(6)+"deg  turnRate="+(dh/marks[mi]).toFixed(1).padStart(5)+"deg/s");
      mi++;
    }
  }
 }
});});
