-- Restrict the PO bucket at the storage layer (defence in depth).
-- The app also validates real file contents on the server.

update storage.buckets
set file_size_limit = 10485760,
    allowed_mime_types = array['application/pdf','image/jpeg','image/png']
where id = 'po-uploads';
