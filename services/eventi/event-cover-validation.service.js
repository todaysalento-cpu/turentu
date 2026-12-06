import { createHash } from 'node:crypto';
import sharp from 'sharp';

const mimeTypes = {
    jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif',avif:'image/avif'
};

export async function inspectCoverImage(buffer,contentType){
    const image=sharp(buffer,{failOn:'warning',limitInputPixels:20_000_000});
    const metadata=await image.metadata();
    const format=metadata.format==='heif'&&metadata.compression==='av1'?'avif':metadata.format;
    if(!Object.hasOwn(mimeTypes,format) ||
       (contentType&&contentType!=='application/octet-stream'&&contentType!==mimeTypes[format])){
        throw new Error('Formato immagine non valido');
    }
    const {width,height}=metadata;
    if(!width||!height||Math.min(width,height)<200||Math.max(width,height)<300){
        throw new Error('Risoluzione insufficiente');
    }
    if(Math.max(width,height)/Math.min(width,height)>5){
        throw new Error('Proporzioni immagine non valide');
    }
    // La decodifica rileva anche file troncati con intestazione valida.
    await image.resize(32,32,{fit:'inside'}).raw().toBuffer();
    return {format,width,height,sha256:createHash('sha256').update(buffer).digest('hex')};
}
