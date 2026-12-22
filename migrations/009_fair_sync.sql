-- Fair tracker sync: the tracker's values at the last sync, to tell app edits from tracker changes
ALTER TABLE fairs ADD COLUMN sync TEXT;
