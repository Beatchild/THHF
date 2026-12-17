'use server';

import { adminStorage, getStorageBucketName } from '@/lib/firebase-admin';
import { v4 as uuidv4 } from 'uuid';

export async function uploadImageAction(formData: FormData) {
  try {
    const file = formData.get('file') as File;
    if (!file) throw new Error('No file provided');

    const bytes = new Uint8Array(await file.arrayBuffer());
    const ext = file.name.split('.').pop();
    const filename = `blog-images/${Date.now()}-${uuidv4()}.${ext}`;

    const bucketName = getStorageBucketName();
    if (!bucketName) throw new Error('No storage bucket configured');
    
    const bucket = adminStorage.bucket(bucketName);
    const fileRef = bucket.file(filename);

    const token = uuidv4(); // Generate a secure token

    await fileRef.save(bytes, {
      metadata: {
        contentType: file.type,
        metadata: {
          firebaseStorageDownloadTokens: token, // This makes the URL work FOREVER without changing rules!
        }
      },
    });

    const url = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(filename)}?alt=media&token=${token}`;

    return { url };
  } catch (error: any) {
    console.error('Upload error:', error);
    return { error: error.message };
  }
}
