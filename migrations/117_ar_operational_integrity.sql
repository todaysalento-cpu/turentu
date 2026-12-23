BEGIN;

ALTER TABLE public.prenotazioni ADD CONSTRAINT ar_booking_pair_check CHECK ((ar_group_id IS NULL AND ar_tratta IS NULL) OR (ar_group_id IS NOT NULL AND ar_tratta IS NOT NULL AND ar_tratta IN ('andata','ritorno')));

ALTER TABLE public.prenotazioni ADD CONSTRAINT ar_booking_leg_unique UNIQUE (ar_group_id,ar_tratta);

ALTER TABLE public.prenotazioni ADD CONSTRAINT ar_booking_ride_unique UNIQUE (ar_group_id,corsa_id);

ALTER TABLE public.prenotazioni ADD CONSTRAINT ar_booking_group_owner_fk FOREIGN KEY (ar_group_id,cliente_id) REFERENCES public.ar_gruppi(id,cliente_id) ON DELETE RESTRICT;

COMMIT;
