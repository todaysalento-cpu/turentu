import { generateSocialDrafts } from '../../services/social/social-content.service.js';
import express from 'express';
import { pool } from '../../db/db.js';
const router=express.Router();
router.get('/settings',async(req,res)=>{res.json((await pool.query('SELECT * FROM public.social_settings WHERE id=1')).rows[0]);});
router.get('/posts',async(req,res)=>{res.json((await pool.query('SELECT * FROM public.social_posts ORDER BY id DESC LIMIT 100')).rows);});
router.get('/publications',async(req,res)=>{res.json((await pool.query('SELECT * FROM public.social_publications ORDER BY id DESC LIMIT 100')).rows);});
router.post('/content/preview',async(req,res,next)=>{try{res.json(await generateSocialDrafts());}catch(e){next(e);}});
export default router;
