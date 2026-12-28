# Tripo Studio workflows

Start with the inputs the user already has. Run only the requested steps and
wait for each task to succeed before using its outputs.

## Four-view handoff

1. For four views from one image, call `tripo_generate_multiview_images` with
   `image_id` or an uploaded `image_key`. Read `task.image_ids` from
   `tripo_get_image_task` and look up each image with `tripo_get_image_asset`.
2. Map each `result_key` to its direction. Ignore file order and filenames.
   If the labels contradict the images, pause for a corrected mapping.
   For a views-only request, deliver the requested views and stop.
3. For modeling, [upload](delivery.md) the bytes from each generated view's
   `download_url` separately. Keep each returned `object_key` paired with its
   direction. If the host cannot transfer the bytes, ask for uploaded inputs.
4. Set the matching fields on `tripo_multiview_to_model`. Supply `front` and at
   least one of `left`, `right` or `back` for the same subject. Ask for missing
   required views before submitting. For multiview texturing, place the same
   mapping under `tripo_texture_model.images`.

For Smart Mesh (`family: smart_mesh`), P1 means Nexus v1 and P2 means Nexus v2.
Use the corresponding `model_version` from the connected schema.

## Segment and edit selected parts

1. Call `tripo_segment_model` with the requested `segmentation_granularity`.
   Use the new model ID from `task.model_ids` for subsequent edits. For
   segmentation alone, deliver that model and stop.
2. Read the segmented model with `tripo_get_model_asset`. When
   `parts_known=true`, match the selection to exact entries in `part_names`.
   If the catalogue is unavailable or a selection is ambiguous, pause the
   selective edit. Local mesh labels cannot establish server part names.
3. Pass the segmented model's ID as `source_model_id` and the selected
   `part_names` to `tripo_complete_model`, `tripo_texture_model` or
   `tripo_smart_low_poly_model` as requested.

For completion of **all** parts, call `tripo_complete_model` directly without
`part_names`. Skip the catalogue lookup even if `parts_known=false`.

## Rig, select a preset and bake an animation

1. Call `tripo_rig_model` with the subject's `topology` and the requested rig
   `spec`. Keep the new rigged model ID from `task.model_ids` for both
   retargeting and export.
2. For a named action, filter `tripo_list_motion_presets` by the rig's
   `topology`. Match `title` and `action_type`, following `next_page_token`
   as `page_token` with the same filter if needed. Skip lookup for a supplied
   preset ID.
3. Call `tripo_retarget_model` with the rigged `source_model_id`,
   `motion_source: preset` and the exact `motion_id`, including its prefix.
   For a skeleton-only clip, deliver `task.retarget_result.download_url`
   with `animation_clip` and `expires_at`.
4. To include the mesh, call `tripo_export_model` on the same rigged model
   with `format` set to `glb`, `fbx` or `usdz`. Set `animations` to the
   selected retarget `task_id` values in the requested order. For existing clips,
   find these IDs in `tripo_get_model_asset.animations[].task_id`. Omitting
   `animations` exports the rig without clips.
5. Pass the successful export's `task.export_id` to `tripo_get_model_export`
   for [delivery](delivery.md).
