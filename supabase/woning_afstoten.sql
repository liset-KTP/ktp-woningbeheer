-- ============================================================
-- KTP Interflex – Woningbeheer: WONING GAAT ERUIT (AFSTOTEN)
--   afstoten_per            = datum waarop de woning eruit gaat (NULL = nog onbekend)
--   geen_nieuwe_aankomsten  = true: geen nieuwe reserveringen/aankomsten/verhuizingen
--                             naar deze woning (app blokkeert de melding)
-- Een woning met een van beide gezet krijgt een rood balkje in de app.
-- Eenmalig uitvoeren in Supabase > SQL Editor.
-- ============================================================
ALTER TABLE public.woningen ADD COLUMN IF NOT EXISTS afstoten_per date;
ALTER TABLE public.woningen ADD COLUMN IF NOT EXISTS geen_nieuwe_aankomsten boolean NOT NULL DEFAULT false;
