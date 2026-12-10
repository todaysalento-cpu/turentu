import multer from 'multer';
import sharp from 'sharp';
import {v2 as cloudinary} from 'cloudinary';
import {randomUUID} from 'node:crypto';
export function mountTodayPhotos(r,{manage,wrap}){
 const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:8*1024*1024,files:1,fields:0,parts:1}}).single('foto');
 r.post('/aziende/:id/vetrina/upload/:kind',manage,(req,res,next)=>upload(req,res,e=>e?res.status(400).json({error:'File non valido o superiore a 8 MB'}):next()),wrap(async(req,res)=>{
  const kind=req.params.kind;if(!['logo','cover','product'].includes(kind)||!req.file)return res.status(400).json({error:'Seleziona una foto valida'});
  const {TODAY_CLOUDINARY_CLOUD_NAME:cloud_name,TODAY_CLOUDINARY_API_KEY:api_key,TODAY_CLOUDINARY_API_SECRET:api_secret}=process.env;
  if(!cloud_name||!api_key||!api_secret)return res.status(503).json({error:'Cloudinary Today non configurato'});
  let buffer;try{const img=sharp(req.file.buffer,{limitInputPixels:25000000});const meta=await img.metadata();if(!['jpeg','png','webp'].includes(meta.format)|| (meta.pages||1)>1)throw Error();const size=kind==='logo'?600:kind==='cover'?1800:1200;buffer=await img.rotate().resize({width:size,height:size,fit:'inside',withoutEnlargement:true}).webp({quality:82}).toBuffer();}catch{return res.status(400).json({error:'Immagine JPEG, PNG o WebP non valida'});}
  try{const result=await new Promise((resolve,reject)=>{const stream=cloudinary.uploader.upload_stream({cloud_name,api_key,api_secret,resource_type:'image',public_id:'today/'+req.params.id+'/'+kind+'/'+randomUUID(),overwrite:false,format:'webp'},(err,data)=>err?reject(err):resolve(data));stream.end(buffer);});if(!result?.secure_url?.startsWith('https://'))throw Error();res.status(201).json({url:result.secure_url});}catch{return res.status(502).json({error:'Caricamento Cloudinary non riuscito'});}
 }));
}
