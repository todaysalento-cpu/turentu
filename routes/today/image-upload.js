import multer from 'multer';
import sharp from 'sharp';
import {v2 as cloudinary} from 'cloudinary';
import {randomUUID} from 'node:crypto';
export function mountImageUpload(r,{pool,wrap,manage}) {
 const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:8*1024*1024,files:1,fields:0,parts:2}}).single('foto');
 r.post('/aziende/:id/vetrina/upload/:kind',manage,(req,res,next)=>upload(req,res,e=>e?res.status(400).json({error:'File non valido o superiore a 8 MB'}):next()),wrap(async(req,res)=>{
 const kind=req.params.kind, sizes={logo:600,cover:1800,product:1200};
 if(!Object.hasOwn(sizes,kind)||!req.file)return res.status(400).json({error:'Foto o categoria mancante'});
 const cloud_name=process.env.TODAY_CLOUDINARY_CLOUD_NAME,api_key=process.env.TODAY_CLOUDINARY_API_KEY,api_secret=process.env.TODAY_CLOUDINARY_API_SECRET;
 if(!cloud_name||!api_key||!api_secret)return res.status(503).json({error:'Credenziali Cloudinary Today mancanti nel backend'});
 let buffer;
 try {const img=sharp(req.file.buffer,{limitInputPixels:40000000});const meta=await img.metadata();if(!['jpeg','png','webp'].includes(meta.format)||(meta.pages||1)>1)throw Error('Formato');buffer=await img.rotate().resize(sizes[kind],sizes[kind],{fit:'inside',withoutEnlargement:true}).webp({quality:85}).toBuffer();}catch{return res.status(400).json({error:'Immagine non valida: usa JPEG, PNG o WebP statico'});}
 const membership=await pool.query("SELECT 1 FROM today.aziende_utenti WHERE azienda_id=$1 AND utente_id=$2 AND ruolo IN ('titolare','responsabile')",[req.params.id,req.user.id]);
 if(!membership.rowCount)return res.status(403).json({error:'Permesso negato'});
 try {const result=await new Promise((resolve,reject)=>{cloudinary.uploader.upload_stream({cloud_name,api_key,api_secret,resource_type:'image',public_id:'today/'+req.params.id+'/'+kind+'/'+randomUUID(),overwrite:false,format:'webp',timeout:30000},(err,data)=>err?reject(err):resolve(data)).end(buffer);});if(!result?.secure_url?.startsWith('https://'))throw Error('URL');res.status(201).json({url:result.secure_url});}catch(e){console.error('[Today image upload]',e.http_code||e.name||'error');res.status(502).json({error:'Caricamento Cloudinary non riuscito: verifica configurazione e quota'});}
 }));
}
