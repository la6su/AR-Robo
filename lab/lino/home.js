import * as T from '../vendor/three.module.js'
import {loadLino} from './model.js'
import {createContinuity} from '../continuity.js'
const $=id=>document.getElementById(id)
const video=$('video'),canvas=$('view'),bg=$('bg'),frame=$('frame'),ctx=bg.getContext('2d')
const scene=new T.Scene(),camera=new T.PerspectiveCamera(26,16/9,.005,35),continuity=createContinuity()
let renderer,model,t=0,moving=false,paused=false,mode='studio',canSee=true,stream,worker,epoch=0,busy=false,dirty=true,last=0,fitW=0,fitH=0
const test=new URLSearchParams(location.search).get('tag')==='demo'
const light=new T.DirectionalLight(0xfff5e4,2.1);light.position.set(-2,4,3)
const edge=new T.DirectionalLight(0xffe6c6,.85);edge.position.set(1,2,-3)
scene.add(light,edge,new T.HemisphereLight(0xfcfaff,0xcacbc1,1.67))
const cues=[[0,'Выберите стакан на столе'],[.01,'Вижу стакан справа.'],[1.16,'Подъезжаю к столу.'],[3.28,'Беру за стенки.'],[4.9,'Готово, держу.'],[6.1,'Везу на кухню.'],[8.84,'Ставлю на подставку.'],[10.5,'Стакан на кухне.']]
function error(text=''){$('message').hidden=!text;$('message').textContent=text}
function status(){
 const ready=!!model&&canSee
 $('tap').hidden=!ready||t>0||moving
 $('stop').hidden=!ready||!moving
 $('run').disabled=!ready;$('emergency').disabled=!moving
 $('run').textContent=t>=12?'Повторить':moving?'Пауза':t?'Продолжить':'Указать стакан'
 $('badge').textContent=mode==='studio'?'3D  /  LINO':!canSee?'Ищу метку':mode==='camera'?'AR  /  ID 0':'AR  /  ДЕМО'
 const label=!canSee?'Покажите метку целиком':paused?'Остановлено':cues.filter(x=>x[0]<=t).at(-1)[1]
 if($('line').textContent!==label)$('line').textContent=label
 $('seek').value=t;$('time').textContent=t.toFixed(1).replace('.',',')+' / 12 с'
}
function toggle(){
 if(!canSee||!model)return
 if(t>=12)t=0
 moving=!moving;paused=!moving;last=performance.now();dirty=true;status()
}
function hold(){moving=false;paused=true;dirty=true;status()}
$('tap').onclick=$('run').onclick=toggle;$('stop').onclick=$('emergency').onclick=hold
$('reset').onclick=()=>{t=0;moving=paused=false;dirty=true;status()}
$('seek').oninput=e=>{t=+e.target.value;moving=paused=false;dirty=true;status()}
function project(el,ob,y=0){
 const q=new T.Vector3(0,y,0).applyMatrix4(ob.matrixWorld).project(camera)
 el.style.left=(q.x+1)*50+'%';el.style.top=(1-q.y)*50+'%'
}
function draw(){
 if(!model)return
 const ratio=Math.min(1.5,devicePixelRatio||1)
 const w=frame.clientWidth,h=frame.clientHeight
 if(!w||!h)return
 if(fitW!==w||fitH!==h){
  fitW=w;fitH=h;renderer.setSize(Math.round(w*ratio),Math.round(h*ratio),false)
 }
 if(mode==='studio'){
  camera.aspect=w/h;camera.position.set(.13,.74+1.55,Math.max(4.16,3.8/camera.aspect)+.4)
  camera.lookAt(0,.66,.2);camera.updateProjectionMatrix()
 }
 model.apply(t);model.world.visible=canSee
 renderer.render(scene,camera)
 project($('tap'),model.cup);project($('stop'),model.stop,.296)
 status()
}
function tick(now){
 if(moving&&canSee&&!document.hidden){
  t=Math.min(12,t+Math.max(0,now-last)/1000)
  if(t===12)moving=false
  dirty=true
 }
 last=now
 if(dirty){draw();dirty=false}
 requestAnimationFrame(tick)
}
new ResizeObserver(()=>dirty=true).observe(frame)
document.addEventListener('visibilitychange',()=>{last=performance.now()})
function cleanup(){
 epoch++;worker?.terminate();worker=null;busy=false;stream?.getTracks().forEach(x=>x.stop());stream=null;video.srcObject=null;continuity.reset()
}
window.addEventListener('pagehide',cleanup)
function studio(){
 cleanup();mode='studio';canSee=true;frame.style.aspectRatio='';frame.style.maxWidth=''
 camera.position.set(0,0,0);camera.quaternion.identity()
 model.world.matrix.identity();model.world.matrixWorldNeedsUpdate=true
 bg.hidden=true;canvas.style.opacity=1
 $('demo').setAttribute('aria-pressed','true');$('ar').setAttribute('aria-pressed','false');dirty=true;error()
}
const basis=new T.Matrix4().makeScale(1,-1,-1)
const plane=new T.Matrix4().makeScale(.083,-.083,-.083).multiply(new T.Matrix4().makeRotationX(Math.PI/2))
function place({image,K,result,start}){
 const w=image.width,h=image.height
 if(bg.width!==w||bg.height!==h||!frame.style.aspectRatio){
  bg.width=w;bg.height=h;frame.style.aspectRatio=w+'/'+h;frame.style.maxWidth='min(100%,'+(80*w/h)+'svh)'
 }
 ctx.drawImage(image,0,0);image.close()
 const filtered=continuity.update(result.hit,start,K)
 canSee=!!filtered.pose&&filtered.alpha>.6
 if(!canSee&&moving)hold()
 if(canSee){
  const n=.005,r=filtered.pose.R,p=filtered.pose.t
  camera.projectionMatrix.makePerspective(-K.cx*n/K.fx,(w-K.cx)*n/K.fx,K.cy*n/K.fy,-(h-K.cy)*n/K.fy,n,30)
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
  model.world.matrix.set(r[0],r[1],r[2],p[0],r[3],r[4],r[5],p[1],r[6],r[7],r[8],p[2],0,0,0,1).premultiply(basis).multiply(plane)
  model.world.matrixWorldNeedsUpdate=true
 }
 dirty=true
}
async function ar(synthetic){
 studio();const id=epoch
 function fail(e){if(id===epoch){studio();error(e)}}
 try{
  if(!synthetic){
   if(!navigator.mediaDevices?.getUserMedia)return fail('Для камеры нужен HTTPS или localhost. Можно воспользоваться 3D-режимом.')
   const got=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},width:{ideal:960}},audio:false})
   if(id!==epoch){got.getTracks().forEach(track=>track.stop());return}
   stream=got;video.srcObject=got;await video.play()
   if(id!==epoch)return
  }
  mode=synthetic?'tag':'camera';canSee=false;bg.hidden=false;dirty=true
  camera.position.set(0,0,0);camera.quaternion.identity()
  $('demo').setAttribute('aria-pressed','false');$('ar').setAttribute('aria-pressed','true')
  worker=new Worker(new URL('../worker.js',import.meta.url),{type:'module'})
  worker.onerror=()=>fail('Не запустился трекер метки.')
  let seq=0
  async function send(){
   if(id!==epoch||busy)return
   if(document.hidden){requestAnimationFrame(send);return}
   busy=true
   try{
    const bitmap=synthetic?null:await createImageBitmap(video)
    if(id!==epoch){bitmap?.close();return}
    const start=performance.now()
    worker.postMessage({epoch:id,bitmap,mode:'adaptive',size:104,time:start,frameId:++seq,start,captureMs:0,path:'bitmap'},bitmap?[bitmap]:[])
   }catch{fail('Камера перестала передавать кадры.')}
  }
  worker.onmessage=({data})=>{
   if(id!==epoch){data.image?.close();return}
   busy=false
   if(data.error)return fail('Ошибка трекера. Вернитесь в 3D и повторите.')
   if(data.image)place(data)
   requestAnimationFrame(send)
  }
 }catch{fail('Не удалось открыть камеру. Проверьте доступ в браузере или выберите 3D.')}
}
async function main(){
 $('ar').disabled=$('demo').disabled=true
 renderer=new T.WebGLRenderer({canvas,alpha:true,antialias:true})
 model=await loadLino();model.world.matrixAutoUpdate=false;scene.add(model.world)
 // Soft contact patches in lightweight preview.
 for(const [parent,x,z,w,d] of [[model.world.getObjectByName('Drive'),0,0,.49,.39],[model.world,.927,.659,.32,.23],[model.world,-.92,.642,.43,.22]]){
  const m=new T.MeshBasicMaterial({color:0x21281e,transparent:true,opacity:.11,depthWrite:false})
  const obj=new T.Mesh(new T.SphereGeometry(1,28,8),m);obj.position.set(x,0,z);obj.scale.set(w,.005,d);parent.add(obj)
 }
 $('demo').onclick=studio;$('ar').onclick=()=>ar(false)
 $('ar').disabled=$('demo').disabled=false
 studio();tick(performance.now())
 if(test)ar(true)
}
main().catch(e=>{error('Для 3D нужны WebGL 2 и запуск через сервер проекта. '+e.message);console.error(e)})

