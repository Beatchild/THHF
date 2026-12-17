import { uploadImageAction } from '@/actions/upload';

// Uploads go through a server action, so the browser no longer needs the Firebase client SDK.
export const uploadImage = async (file: File): Promise<string> => {
  const formData = new FormData();
  formData.append('file', file);
  const result = await uploadImageAction(formData);
  if (result.error) throw new Error(result.error);
  return result.url!;
};
