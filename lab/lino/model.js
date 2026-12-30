// Dedicated reader for the baked, uncompressed Lino Home GLB and the project's slim Three build.
import * as T from '../vendor/three.module.js'
export async function loadLino(){
 const response=await fetch('./Lino-Home.glb')
 if(!response.ok)throw Error('Не удалось загрузить модель')
 const ab=await response.arrayBuffer(),dv=new DataView(ab),jsonSize=dv.getUint32(12,true),start=28+jsonSize
 const doc=JSON.parse(new TextDecoder().decode(new Uint8Array(ab,20,jsonSize)))
 function data(i){
  const a=doc.accessors[i], v=doc.bufferViews[a.bufferView],n={SCALAR:1,VEC2:2,VEC3:3,VEC4:4}[a.type]
  const Type={5126:Float32Array,5123:Uint16Array,5125:Uint32Array,5121:Uint8Array}[a.componentType]
  if(v.byteStride&&v.byteStride!==Type.BYTES_PER_ELEMENT*n)throw Error('Неожиданный формат модели')
  return new Type(ab,start+(v.byteOffset||0)+(a.byteOffset||0),n*a.count)
 }
 const materials=doc.materials.map(m=>{
  const p=m.pbrMetallicRoughness||{},rgb=p.baseColorFactor||[.49,.424,.34]
  const color=new T.Color().setRGB(...rgb.slice(0,3))
  if(m.emissiveFactor)return new T.MeshBasicMaterial({color:0xc2ffe8})
  return new T.MeshPhongMaterial({color,shininess:Math.max(4,82-116*(p.roughnessFactor??.5)),specular:m.name==='OLED'?0x48524e:0x262522,side:2})
 })
 const nodes=doc.nodes.map(n=>{
  const obj=new T.Group();obj.name=n.name
  if(n.translation)obj.position.fromArray(n.translation)
  if(n.rotation)obj.quaternion.fromArray(n.rotation)
  if(n.scale)obj.scale.fromArray(n.scale)
  if(n.mesh!=null)for(const p of doc.meshes[n.mesh].primitives){
   const g=new T.BufferGeometry()
   g.setAttribute('position',new T.Float32BufferAttribute(data(p.attributes.POSITION),3))
   g.setAttribute('normal',new T.Float32BufferAttribute(data(p.attributes.NORMAL),3))
   g.setIndex(Array.from(data(p.indices)));obj.add(new T.Mesh(g,materials[p.material]))
  }
  return obj
 })
 doc.nodes.forEach((n,i)=>n.children?.forEach(j=>nodes[i].add(nodes[j])))
 const world=new T.Group()
 for(const i of doc.scenes[doc.scene??0].nodes)world.add(nodes[i])
 const animation=doc.animations[0],actions=animation.channels.map(c=>{
  const sm=animation.samplers[c.sampler],ob=nodes[c.target.node],times=data(sm.input),vals=data(sm.output)
  const field={rotation:'quaternion',translation:'position',scale:'scale'}[c.target.path],part=ob[field],other=part.clone(),k=vals.length/times.length
  return t=>{
   const at=Math.min(times.length-1,Math.max(0,t*(times.length-1)/(times[times.length-1]-times[0])))
   const i=Math.floor(at),f=at-i
   part.fromArray(vals,i*k)
   if(f&&sm.interpolation==='LINEAR'){
    other.fromArray(vals,(i+1)*k)
    if(field==='quaternion')part.slerp(other,f)
    else part.lerp(other,f)
   }
  }
 })
 return {world,apply:t=>actions.forEach(fn=>fn(t)),cup:world.getObjectByName('Cup'),stop:world.getObjectByName('Base.EStop')}
}
