-- Allow attendance without storing a camera image. Existing photo references remain unchanged.
create or replace function public.complete_attendance_request(p_request_id uuid,p_photo_path text)
returns jsonb language plpgsql set search_path=public as $$
declare r public.punch_requests; e public.employees; a public.attendance;
        changed boolean; count_changed integer; expected text;
begin
    perform pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
    select * into r from punch_requests where request_id=p_request_id;
    if not found or r.status='abandoned' then return attendance_error('request_expired','Lượt chấm công không còn hiệu lực.'); end if;
    if r.status='confirmed' then return r.result; end if;
    perform pg_advisory_xact_lock(hashtextextended(r.employee_id||':'||r.attendance_date::text,0));
    -- Re-read AFTER the employee/day lock: expiry from another intent may have
    -- abandoned this request while completion waited. Avoid opposite row-lock order.
    select * into r from punch_requests where request_id=p_request_id for update;
    if r.status='abandoned' then return attendance_error('request_expired','Lượt chấm công không còn hiệu lực.'); end if;
    expected := r.attendance_date::text||'/'||r.employee_id||'/'||r.action||'/'||r.request_id::text||'.jpg';
    if p_photo_path is not null and (p_photo_path<>expected or not exists(select 1 from storage.objects where bucket_id='attendance-photos' and name=p_photo_path)) then
        return attendance_error('photo_required','Ảnh minh chứng chưa được lưu.',503);
    end if;
    if r.action='in' then
        insert into attendance(attendance_date,employee_id,is_arrive,arrived_at,last_distance,checkin_photo)
            values(r.attendance_date,r.employee_id,true,r.occurred_at,(r.context->>'distance')::double precision,p_photo_path)
            on conflict(attendance_date,employee_id) do nothing;
    else
        update attendance set departed_at=r.occurred_at,last_distance=(r.context->>'distance')::double precision,checkout_photo=p_photo_path
            where attendance_date=r.attendance_date and employee_id=r.employee_id and departed_at is null and arrived_at<=r.occurred_at;
    end if;
    get diagnostics count_changed = row_count;
    changed := count_changed>0;
    select * into a from attendance where attendance_date=r.attendance_date and employee_id=r.employee_id;
    if not found then return attendance_error('arrival_required','Chưa có giờ vào hôm nay.',422); end if;
    select * into e from employees where employee_id=r.employee_id;
    update punch_requests set status='confirmed',result=attendance_receipt(r,e,a,changed) where request_id=p_request_id returning * into r;
    return r.result;
end;
$$;
